import { addDays, isValidDate, nowInJst } from "../lib/date";
import { AWAITING_MERCHANT } from "../types/expense";
import { createDescriber, type MailImportStore } from "./mail-import";
import { PAYPAY_RECEIVED, PAYPAY_SENT, PAYPAY_UNNAMED, PAYPAY_UNREADABLE } from "./merchant";

/** 照合キーの見出し。取引履歴の CSV（PayPay:取引番号）と分け、CSV が届いたら結びつける。 */
export const PAYPAY_NOTICE_LABEL = "PayPay通知";

/** 終わった取引を知らせる言い方。宣伝・請求・チャージの通知はどれにも当たらない。 */
const DONE = /(?:支払い?|決済|取引|送金)(?:が|は|を)?(?:完了|しました)|支払いました|利用速報|受け取りました|送りました/;

const YEN = "([\\d,]+) ?円";
const RECEIVED = new RegExp(`^(.+?)(?:さん|様)?から ?${YEN}を? ?受け取りました`, "m");
const SENT = new RegExp(`^(.+?)(?:さん|様)?(?:に|へ) ?${YEN}を? ?(?:送りました|送金しました)`, "m");
const SENT_ACCEPTED = new RegExp(`^(.+?)(?:さん|様)が ?${YEN}を? ?受け取りました`, "m");
const PAID_TO = new RegExp(`^(.+?)(?:で|に|へ)の? ?${YEN}.*支払`, "m");
const STORE_FIELD = /(?:店舗名?|支払い先|利用先|取引先|加盟店名?) ?: ?(.+)$/m;
const AMOUNT_FIELD = new RegExp(`金額 ?:? ?${YEN}`);
const TRANSACTION_ID = /(?:取引|決済)番号 ?:? ?([\w-]+)/;
const USED_ON = /(\d{4})[/年-](\d{1,2})[/月-](\d{1,2})/;

/** PayPay に登録したクレジットカードでの支払い。カードのメールからも届くので登録しない。 */
const PAID_BY_CARD = /支払い?方法.*(?:VISA|Master|JCB|楽天)/i;

export type PayPayNotice = {
	/** 店名。送金と受け取りでは、相手の名前に見出しを付けたもの。文面に見当たらなければ null。 */
	merchant: string | null;
	/** 受け取りは負の値。読み取れなければ null。 */
	amount: number | null;
	date: string;
	transactionId: string | null;
	/** 前に送ったお金を相手が受け取った、という知らせ。 */
	isAcceptance: boolean;
};

/**
 * PayPay アプリの通知を読む。取引の知らせでなければ null を返す。
 * 残高払いの通知の文面は公開されていないので、言い方の違いを広めに受け、読めなかった項目は null で返す。
 */
export function parsePayPayNotice(input: { title: string; body: string }, now: Date = new Date()): PayPayNotice | null {
	const text = `${input.title}\n${input.body}`.normalize("NFKC").replace(/[^\S\n]+/g, " ");
	if (!DONE.test(text) || PAID_BY_CARD.test(text)) {
		return null;
	}

	const [, year, month, day] = USED_ON.exec(text) ?? [];
	const written = `${year}-${month?.padStart(2, "0")}-${day?.padStart(2, "0")}`;
	const common = {
		date: isValidDate(written) ? written : nowInJst(now).slice(0, 10),
		transactionId: TRANSACTION_ID.exec(text)?.[1] ?? null,
		isAcceptance: false,
	};

	const received = RECEIVED.exec(text);
	if (received) {
		return { ...common, merchant: `${PAYPAY_RECEIVED} ${received[1].trim()}`, amount: negate(toAmount(received[2])) };
	}
	const accepted = SENT_ACCEPTED.exec(text);
	const sent = SENT.exec(text) ?? accepted;
	if (sent) {
		return {
			...common,
			merchant: `${PAYPAY_SENT} ${sent[1].trim()}`,
			amount: toAmount(sent[2]),
			isAcceptance: sent === accepted,
		};
	}
	if (/受け取りました|送りました|送金/.test(text)) {
		return { ...common, merchant: null, amount: null };
	}

	const paid = PAID_TO.exec(text);
	// 還元額などが並んでいて、どれが支払いかわからないときは読まない。
	const amounts = [...text.matchAll(new RegExp(`${YEN}(?! ?相当)`, "g"))].map((match) => match[1]);
	const amount = AMOUNT_FIELD.exec(text)?.[1] ?? paid?.[2] ?? (new Set(amounts).size === 1 ? amounts[0] : undefined);
	const store = (STORE_FIELD.exec(text)?.[1] ?? paid?.[1])?.trim().split(" - ")[0];
	return { ...common, merchant: store || null, amount: toAmount(amount) };
}

function toAmount(value: string | undefined): number | null {
	return Number(value?.replaceAll(",", "")) || null;
}

function negate(amount: number | null): number | null {
	return amount === null ? null : -amount;
}

/**
 * PayPay の通知を1件反映する。
 * 金額が読めなければ、集計に響かないよう0円の行に文面だけを残し、あとで読み取りを直せるようにする。
 */
export async function importPayPayNotice(
	store: MailImportStore,
	notice: PayPayNotice,
	input: { title: string; body: string },
	now: Date = new Date(),
): Promise<{ status: "imported" | "unreadable" | "skipped" }> {
	const { merchant, amount, date, transactionId, isAcceptance } = notice;
	const receivedAt = nowInJst(now).replace(/\D/g, "");
	const key = transactionId
		? `PayPay:${transactionId}`
		: `${PAYPAY_NOTICE_LABEL}:${receivedAt}-${amount === null ? "不明" : amount}`;

	// 相手が受け取ったのは、送ってから数日後のことがある。
	const recorded = await store.queryRecordedExpenses(addDays(date, isAcceptance ? -3 : 0), addDays(date, 1));
	const isRecorded = recorded.some(
		(expense) =>
			expense.note.split(/\s+/).includes(key) ||
			(isAcceptance && expense.amount === amount && expense.note.includes(` ${merchant}`)),
	);
	if (isRecorded) {
		return { status: "skipped" };
	}

	const summaryId = await store.fetchSummaryIdByDate(new Date(`${date}T00:00:00Z`));
	const base = { date, paymentMethod: "PayPay" as const };
	if (amount === null) {
		const text = `${input.title} ${input.body}`.replace(/\s+/g, " ").trim().slice(0, 500);
		await store.createExpensePage(
			{ ...base, name: PAYPAY_UNREADABLE, category: AWAITING_MERCHANT, amount: 0, note: `${key} ${text}` },
			summaryId,
		);
		return { status: "unreadable" };
	}

	const described =
		merchant === null
			? { name: PAYPAY_UNNAMED, category: AWAITING_MERCHANT, note: "" }
			: (await createDescriber(store))(merchant);
	await store.createExpensePage(
		{ ...base, name: described.name, category: described.category, amount, note: `${key}${described.note}` },
		summaryId,
	);
	return { status: "imported" };
}
