import { addDays, daysBetween, isValidDate } from "../lib/date";
import type { RecordedExpense } from "../types/expense";
import { createDescriber, type MailImportStore } from "./mail-import";
import { PAYPAY_RECEIVED, PAYPAY_SENT, PAYPAY_UNNAMED } from "./merchant";
import { PAYPAY_NOTICE_LABEL } from "./paypay-notification";

const COLUMNS = {
	date: "取引日",
	paid: "出金金額（円）",
	received: "入金金額（円）",
	type: "取引内容",
	merchant: "取引先",
	method: "取引方法",
	id: "取引番号",
} as const;

/**
 * 登録する取引内容。ほか（チャージ・ポイントなど）は件数だけを返し、黙って落とさない。
 * 個人への送金は割り勘の支払い、受け取りは立て替えの精算とみなし、受け取りはマイナスの支出にする。
 * 手入力でもこのように記録してきたので、それに揃えている。
 */
const RECORDED_TYPES: Record<string, { column: "paid" | "received"; sign: 1 | -1; prefix: string }> = {
	支払い: { column: "paid", sign: 1, prefix: "" },
	送った金額: { column: "paid", sign: 1, prefix: `${PAYPAY_SENT} ` },
	受け取った金額: { column: "received", sign: -1, prefix: `${PAYPAY_RECEIVED} ` },
};

/** PayPay に登録したクレジットカードでの支払い。カードのメールからも届くので登録しない。 */
const OTHER_CARD = /VISA|Master|JCB|楽天/i;

const PAYPAY_LABEL = "PayPay";

/** 手入力の支出と同じ支払いとみなす日付のずれ。 */
const MATCH_DAYS = 1;

/** 1回に書き込む件数の上限。Workers の1回あたりの呼び出し回数に収めるため。 */
const MAX_WRITES = 30;

export class PayPayCsvError extends Error {}

export type PayPayPayment = {
	id: string;
	date: string;
	/** 店名。送金と受け取りでは、相手の名前に見出しを付けたもの。 */
	merchant: string;
	/** 受け取りは負の値。 */
	amount: number;
};

/** PayPay アプリの「取引履歴のダウンロード」で保存した CSV を読む。 */
export function parsePayPayCsv(csv: string): { payments: PayPayPayment[]; others: Record<string, number> } {
	const [header, ...rows] = splitCsv(csv.replace(/^\uFEFF/, ""));
	const normalize = (value: string) => value.normalize("NFKC").trim();
	const names = (header ?? []).map(normalize);
	const indexOf = (column: string) => {
		const index = names.indexOf(normalize(column));
		if (index < 0) {
			throw new PayPayCsvError(`column not found: ${column}`);
		}
		return index;
	};
	const index = {
		date: indexOf(COLUMNS.date),
		paid: indexOf(COLUMNS.paid),
		received: indexOf(COLUMNS.received),
		type: indexOf(COLUMNS.type),
		merchant: indexOf(COLUMNS.merchant),
		method: indexOf(COLUMNS.method),
		id: indexOf(COLUMNS.id),
	};

	const payments = new Map<string, PayPayPayment>();
	const others: Record<string, number> = {};
	for (const row of rows) {
		const type = normalize(row[index.type] ?? "");
		const recordedType = RECORDED_TYPES[type];
		const isOtherCard = recordedType !== undefined && OTHER_CARD.test(row[index.method] ?? "");
		if (recordedType === undefined || isOtherCard) {
			const reason = isOtherCard ? "カードでの支払い" : type || "不明";
			others[reason] = (others[reason] ?? 0) + 1;
			continue;
		}

		const id = normalize(row[index.id] ?? "");
		const date = normalize(row[index.date] ?? "")
			.slice(0, 10)
			.replaceAll("/", "-");
		const amount = Number(normalize(row[index[recordedType.column]] ?? "").replaceAll(",", ""));
		if (!/^[\w-]+$/.test(id) || !isValidDate(date) || !Number.isInteger(amount) || amount <= 0) {
			throw new PayPayCsvError("payment row is not readable");
		}
		if (payments.has(id)) {
			throw new PayPayCsvError("transaction id is duplicated");
		}
		// 店名は「チェーン名 - 店舗名」の形で届くので、前半だけを使う。
		const merchant = normalize(row[index.merchant] ?? "").split(" - ")[0];
		payments.set(id, { id, date, merchant: `${recordedType.prefix}${merchant}`, amount: amount * recordedType.sign });
	}
	return { payments: [...payments.values()].sort((a, b) => a.date.localeCompare(b.date)), others };
}

/** 引用符と、引用符の中のカンマ・改行に対応して CSV を行と列に分ける。空行は捨てる。 */
function splitCsv(csv: string): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let value = "";
	let quoted = false;
	const endRow = () => {
		row.push(value);
		if (row.some((cell) => cell !== "")) {
			rows.push(row);
		}
		row = [];
		value = "";
	};
	for (let i = 0; i < csv.length; i += 1) {
		const char = csv[i];
		if (quoted) {
			if (char !== '"') {
				value += char;
			} else if (csv[i + 1] === '"') {
				value += '"';
				i += 1;
			} else {
				quoted = false;
			}
		} else if (char === '"') {
			quoted = true;
		} else if (char === ",") {
			row.push(value);
			value = "";
		} else if (char === "\n") {
			endRow();
		} else if (char !== "\r") {
			value += char;
		}
	}
	endRow();
	return rows;
}

export type PayPayImportResult = {
	created: number;
	matched: number;
	skipped: number;
	/** 件数の上限で今回は書き込まなかった件数。同じファイルを送り直すと続きから登録する。 */
	remaining: number;
	message: string;
};

/** 通知で登録し、まだ取引履歴と結びついていない支出か。 */
function isFromNotice(note: string): boolean {
	return note.startsWith(`${PAYPAY_NOTICE_LABEL}:`) && !/^PayPay:/m.test(note);
}

/** 通知に載っていた金額。割り勘などで本人が金額を直しても、同じ支払いだとわかるように使う。 */
function billedAmount(expense: RecordedExpense): number {
	return Number(/^[^:]+:\d+-(-?\d+)/.exec(expense.note)?.[1] ?? expense.amount);
}

/** PayPay の取引履歴を反映する。取引番号を備考に残すので、期間の重なる CSV を何度送っても増えない。 */
export async function importPayPayCsv(store: MailImportStore, csv: string): Promise<PayPayImportResult> {
	const { payments, others } = parsePayPayCsv(csv);
	const result = { created: 0, matched: 0, skipped: 0, remaining: 0 };

	if (payments.length > 0) {
		const recorded = await store.queryRecordedExpenses(
			addDays(payments[0].date, -MATCH_DAYS),
			addDays(payments[payments.length - 1].date, MATCH_DAYS + 1),
		);
		const describe = await createDescriber(store);
		const summaryIds = new Map<string, string | null>();
		const used = new Set<string>();

		for (const { id, date, merchant, amount } of payments) {
			const key = `${PAYPAY_LABEL}:${id}`;
			if (recorded.some((expense) => expense.note.split(/\s+/).includes(key))) {
				result.skipped += 1;
				continue;
			}
			if (result.created + result.matched >= MAX_WRITES) {
				result.remaining += 1;
				continue;
			}

			// 通知で登録した支出と、手入力の支出だけを相手にする。ほかの照合キーのある支出とカード払いは、別の支払い。
			const same = recorded
				.filter(
					(expense) =>
						!used.has(expense.pageId) &&
						(isFromNotice(expense.note) ? billedAmount(expense) : expense.amount) === amount &&
						expense.paymentMethod !== "カード" &&
						(isFromNotice(expense.note) || !/[^\s:]+:\S/.test(expense.note)) &&
						daysBetween(expense.date, date) <= MATCH_DAYS,
				)
				.sort(
					(a, b) =>
						Number(b.note.includes(merchant)) - Number(a.note.includes(merchant)) ||
						Number(b.name === PAYPAY_UNNAMED) - Number(a.name === PAYPAY_UNNAMED) ||
						Number(isFromNotice(b.note)) - Number(isFromNotice(a.note)) ||
						daysBetween(a.date, date) - daysBetween(b.date, date),
				)[0];
			const { name, category, note } = describe(merchant || "PayPay（店名なし）");
			if (same) {
				used.add(same.pageId);
				await store.updateExpensePage(same.pageId, {
					...(same.name === PAYPAY_UNNAMED ? { name, category } : {}),
					note: [same.note, key].filter(Boolean).join("\n"),
				});
				result.matched += 1;
				continue;
			}

			const month = date.slice(0, 7);
			if (!summaryIds.has(month)) {
				summaryIds.set(month, await store.fetchSummaryIdByDate(new Date(`${date}T00:00:00Z`)));
			}
			await store.createExpensePage(
				{ name, category, amount, date, paymentMethod: "PayPay", note: `${key}${note}` },
				summaryIds.get(month) ?? null,
			);
			result.created += 1;
		}
	}

	const recordedCount = result.matched + result.skipped;
	const [firstOther] = Object.keys(others);
	const otherCount = Object.values(others).reduce((sum, count) => sum + count, 0);
	const message = [
		`PayPayを${result.created}件登録しました${recordedCount > 0 ? `（${recordedCount}件は登録済み）` : ""}`,
		...(result.remaining > 0 ? [`残り${result.remaining}件あります。同じファイルをもう一度送ってください`] : []),
		...(otherCount > 0 ? [`${firstOther}など${otherCount}件は対象外です`] : []),
	].join("\n");
	return { ...result, message };
}
