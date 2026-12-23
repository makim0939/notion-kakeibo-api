import { addDays, daysBetween, isValidDate } from "../lib/date";
import { createDescriber, type MailImportStore } from "./mail-import";

const COLUMNS = {
	date: "取引日",
	paid: "出金金額（円）",
	type: "取引内容",
	merchant: "取引先",
	method: "取引方法",
	id: "取引番号",
} as const;

/** 支出として登録する取引内容。ほかは件数だけを返し、黙って落とさない。 */
const PAYMENT_TYPE = "支払い";

/** PayPay に登録したクレジットカードでの支払い。カードのメールからも届くので登録しない。 */
const OTHER_CARD = /VISA|Master|JCB|楽天/i;

const PAYPAY_LABEL = "PayPay";

/** 手入力の支出と同じ支払いとみなす日付のずれ。 */
const MATCH_DAYS = 1;

/** 1回に書き込む件数の上限。Workers の1回あたりの呼び出し回数に収めるため。 */
const MAX_WRITES = 30;

export class PayPayCsvError extends Error {}

export type PayPayPayment = { id: string; date: string; merchant: string; amount: number };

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
		type: indexOf(COLUMNS.type),
		merchant: indexOf(COLUMNS.merchant),
		method: indexOf(COLUMNS.method),
		id: indexOf(COLUMNS.id),
	};

	const payments = new Map<string, PayPayPayment>();
	const others: Record<string, number> = {};
	for (const row of rows) {
		const type = normalize(row[index.type] ?? "");
		const isOtherCard = type === PAYMENT_TYPE && OTHER_CARD.test(row[index.method] ?? "");
		if (type !== PAYMENT_TYPE || isOtherCard) {
			const reason = isOtherCard ? "カードでの支払い" : type || "不明";
			others[reason] = (others[reason] ?? 0) + 1;
			continue;
		}

		const id = normalize(row[index.id] ?? "");
		const date = normalize(row[index.date] ?? "")
			.slice(0, 10)
			.replaceAll("/", "-");
		const amount = Number(normalize(row[index.paid] ?? "").replaceAll(",", ""));
		if (!/^[\w-]+$/.test(id) || !isValidDate(date) || !Number.isInteger(amount) || amount <= 0) {
			throw new PayPayCsvError("payment row is not readable");
		}
		// ポイントと残高を併用した支払いは、同じ取引番号の行に分かれていても1件にまとめる。
		const same = payments.get(id);
		payments.set(id, {
			id,
			date,
			merchant: normalize(row[index.merchant] ?? ""),
			amount: amount + (same?.amount ?? 0),
		});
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

			// 手入力の支出だけを相手にする。照合キーのある支出は、別の支払いだとわかっている。
			const byHand = recorded
				.filter(
					(expense) =>
						!used.has(expense.pageId) &&
						expense.amount === amount &&
						!/[^\s:]+:\S/.test(expense.note) &&
						daysBetween(expense.date, date) <= MATCH_DAYS,
				)
				.sort((a, b) => daysBetween(a.date, date) - daysBetween(b.date, date))[0];
			if (byHand) {
				used.add(byHand.pageId);
				await store.updateExpensePage(byHand.pageId, { note: [byHand.note, key].filter(Boolean).join("\n") });
				result.matched += 1;
				continue;
			}

			const { name, category, note } = describe(merchant || "PayPay（店名なし）");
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

	const message = [
		`PayPay：新しく${result.created}件を登録（登録済み${result.matched + result.skipped}件）`,
		...(result.remaining > 0 ? [`残り${result.remaining}件。同じファイルをもう一度送ってください。`] : []),
		...Object.entries(others).map(([type, count]) => `登録しない取引：${type} ${count}件`),
	].join("\n");
	return { ...result, message };
}
