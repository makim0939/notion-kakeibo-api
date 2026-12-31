import { isValidDate } from "../lib/date";

/**
 * 決済メールの種類。
 * - confirmed: 楽天カードの確定版。店名まで載る。楽天ペイ・QUICPay などカード払い全般が含まれる
 * - flash: 楽天カードの速報版。翌日に届くが、日付と金額しか載らない
 * - suica: 楽天ペイからの Suica チャージ完了。直後に届く
 * - pay: 楽天ペイアプリで払った店からの支払い完了。直後に届き、店名が載る
 * - order: 楽天ペイ（オンライン決済）の注文受付。サイト名が載るが、請求されるとは限らない
 */
export type PaymentMailKind = "confirmed" | "flash" | "suica" | "pay" | "order";

export type PaymentMail = {
	id: string;
	from: string;
	subject: string;
	/** HTML でもプレーンテキストでもよい。 */
	body: string;
};

export type MailCharge = {
	/** YYYY-MM-DD。 */
	date: string;
	amount: number;
	/** 利用先。速報版には載らないので null。 */
	merchant: string | null;
};

export type ParsedPaymentMail = { kind: PaymentMailKind; charges: MailCharge[] };

/** 対象のメールなのに中身を読み取れなかった。書式変更の可能性があるので、黙って捨てない。 */
export class PaymentMailFormatError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PaymentMailFormatError";
	}
}

const CARD_SENDER = "info@mail.rakuten-card.co.jp";
// 2026年10月26日に送信元のドメインが変わった。
const PAY_SENDERS = ["no-reply@mail.pay.rakuten.co.jp", "no-reply@pay.rakuten.co.jp"];
const ORDER_SENDER = "order@mail.checkout.rakuten.co.jp";

const CONFIRMED_ROW = /(\d{4}\/\d{2}\/\d{2}) (\S.{0,99}?) ([-−]?[\d,]+) ?円 支払方法/g;
const CONFIRMED_TOTAL = /合計 ([-−]?[\d,]+) ?円/g;
const FLASH_ROW = /(\d{4}\/\d{2}\/\d{2}) (?:本人|家族) ([-−]?[\d,]+) ?円/g;
const USED_DATE = /ご利用日時 (\d{4}\/\d{2}\/\d{2})/;
const SUICA_AMOUNT = / 金額 ([\d,]+) ?円/;
const PAY_STORE = /ご利用店舗 (\S.{0,99}?) (?:電話番号|ご利用日時) /;
// ポイントや残高で払ったぶんは、カードに請求されないので数えない。
const PAY_CARD_AMOUNT = / クレジットカード [¥￥] ?([\d,]+)/;
const ORDER_SITE = /ご利用サイト ?[：:] ?(\S.{0,99}?) サイトURL/;
const ORDER_DATE = /ご注文日 ?[：:] ?(\d{4}-\d{2}-\d{2})/;
const ORDER_AMOUNT = /お支払い金額 ?[：:] ?([\d,]+) ?円/;

/** 決済メールから利用明細を取り出す。家計簿に関係しないメールは null。 */
export function parsePaymentMail(mail: PaymentMail): ParsedPaymentMail | null {
	const kind = detectKind(mail);
	if (kind === null) {
		return null;
	}

	const text = toPlainText(mail.body);
	const charges = PARSERS[kind](text);

	if (charges.length === 0) {
		throw new PaymentMailFormatError(`no charges found in ${kind} mail`);
	}
	if (charges.some((charge) => !isValidDate(charge.date) || !Number.isSafeInteger(charge.amount))) {
		throw new PaymentMailFormatError(`invalid charge in ${kind} mail`);
	}

	// 0円の明細は Notion に登録する意味がない。
	return { kind, charges: charges.filter((charge) => charge.amount !== 0) };
}

function detectKind(mail: PaymentMail): PaymentMailKind | null {
	const sender = (/<([^>]+)>/.exec(mail.from)?.[1] ?? mail.from).trim().toLowerCase();

	if (sender === CARD_SENDER && mail.subject.includes("カード利用のお知らせ")) {
		return mail.subject.includes("速報版") ? "flash" : "confirmed";
	}
	if (PAY_SENDERS.includes(sender) && mail.subject.includes("Suica入金") && mail.subject.includes("完了")) {
		return "suica";
	}
	if (PAY_SENDERS.includes(sender) && mail.subject.includes("楽天ペイお支払い完了")) {
		return "pay";
	}
	if (sender === ORDER_SENDER && mail.subject.includes("注文受付")) {
		return "order";
	}
	return null;
}

function parseConfirmed(text: string): MailCharge[] {
	const charges = [...text.matchAll(CONFIRMED_ROW)].map((match) => ({
		date: toIsoDate(match[1]),
		merchant: match[2],
		amount: toAmount(match[3]),
	}));

	// 読み落としを検知するため、メールに書かれた合計（区分ごとに1つ）と突き合わせる。
	const stated = [...text.matchAll(CONFIRMED_TOTAL)].reduce((sum, match) => sum + toAmount(match[1]), 0);
	const parsed = charges.reduce((sum, charge) => sum + charge.amount, 0);
	if (stated !== parsed) {
		throw new PaymentMailFormatError(`total mismatch: stated ${stated}, parsed ${parsed}`);
	}

	return charges;
}

function parseFlash(text: string): MailCharge[] {
	return [...text.matchAll(FLASH_ROW)].map((match) => ({
		date: toIsoDate(match[1]),
		merchant: null,
		amount: toAmount(match[2]),
	}));
}

function parseSuica(text: string): MailCharge[] {
	const date = USED_DATE.exec(text)?.[1];
	const amount = SUICA_AMOUNT.exec(text)?.[1];
	return date && amount ? [{ date: toIsoDate(date), merchant: "Suicaチャージ", amount: toAmount(amount) }] : [];
}

function parsePay(text: string): MailCharge[] {
	const date = USED_DATE.exec(text)?.[1];
	const merchant = PAY_STORE.exec(text)?.[1];
	const amount = PAY_CARD_AMOUNT.exec(text)?.[1];
	return date && merchant && amount ? [{ date: toIsoDate(date), merchant, amount: toAmount(amount) }] : [];
}

function parseOrder(text: string): MailCharge[] {
	const date = ORDER_DATE.exec(text)?.[1];
	const merchant = ORDER_SITE.exec(text)?.[1];
	const amount = ORDER_AMOUNT.exec(text)?.[1];
	return date && merchant && amount ? [{ date, merchant, amount: toAmount(amount) }] : [];
}

const PARSERS: Record<PaymentMailKind, (text: string) => MailCharge[]> = {
	confirmed: parseConfirmed,
	flash: parseFlash,
	suica: parseSuica,
	pay: parsePay,
	order: parseOrder,
};

function toIsoDate(value: string): string {
	return value.replaceAll("/", "-");
}

function toAmount(value: string): number {
	return Number(value.replaceAll(",", "").replace("−", "-"));
}

/** HTML のタグを落とし、空白の連続を1つにまとめる。表のセル同士がくっつかないようタグは空白に置き換える。 */
export function toPlainText(body: string): string {
	return stripTags(body).replace(BLANKS, " ");
}

/** 本文を、見た目の行に近い単位に分ける。空の行は捨てる。 */
export function toLines(body: string): string[] {
	const isHtml = /<(?:br|p|div|td)\b/i.test(body);
	return stripTags(isHtml ? body.replace(/\s+/g, " ").replace(LINE_BREAKING_TAG, "\n") : body)
		.split("\n")
		.map((line) => line.replace(BLANKS, " ").trim())
		.filter((line) => line !== "");
}

const BLANKS = /(?:\s|\u200b|\u200c|\u200d|\ufeff)+/g;
const LINE_BREAKING_TAG = /<\/?(?:br|p|div|t[drh]|table|li|h\d)\b[^>]*>/gi;

function stripTags(body: string): string {
	return body
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<(style|script|head|title)\b[\s\S]*?<\/\1>/gi, " ")
		.replace(/<[^>]*>/g, " ")
		.replace(/&(#x[\da-f]{1,6}|#\d{1,7}|[a-z]+);/gi, decodeEntity);
}

const NAMED_ENTITIES: Record<string, string> = {
	nbsp: " ",
	yen: "¥",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	amp: "&",
	minus: "−",
	ndash: "–",
	mdash: "—",
	middot: "·",
	times: "×",
};

/** HTML の文字参照を1つ戻す。知らないものは、あとで気づけるようにそのまま残す。 */
function decodeEntity(entity: string, body: string): string {
	if (!body.startsWith("#")) {
		return NAMED_ENTITIES[body.toLowerCase()] ?? entity;
	}
	const code = /^#x/i.test(body) ? Number.parseInt(body.slice(2), 16) : Number(body.slice(1));
	return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
}
