import { isValidDate } from "../lib/date";

/**
 * 決済メールの種類。
 * - confirmed: 楽天カードの確定版。店名まで載る。楽天ペイ・QUICPay などカード払い全般が含まれる
 * - flash: 楽天カードの速報版。翌日に届くが、日付と金額しか載らない
 * - suica: 楽天ペイからの Suica チャージ完了。直後に届く
 */
export type PaymentMailKind = "confirmed" | "flash" | "suica";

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
const PAY_SENDER = "no-reply@mail.pay.rakuten.co.jp";

const CONFIRMED_ROW = /(\d{4}\/\d{2}\/\d{2}) (\S.{0,99}?) ([-−]?[\d,]+) ?円 支払方法/g;
const CONFIRMED_TOTAL = /合計 ([-−]?[\d,]+) ?円/g;
const FLASH_ROW = /(\d{4}\/\d{2}\/\d{2}) (?:本人|家族) ([-−]?[\d,]+) ?円/g;
const SUICA_DATE = /ご利用日時 (\d{4}\/\d{2}\/\d{2})/;
const SUICA_AMOUNT = / 金額 ([\d,]+) ?円/;

/** 決済メールから利用明細を取り出す。家計簿に関係しないメールは null。 */
export function parsePaymentMail(mail: PaymentMail): ParsedPaymentMail | null {
	const kind = detectKind(mail);
	if (kind === null) {
		return null;
	}

	const text = toPlainText(mail.body);
	const charges = kind === "confirmed" ? parseConfirmed(text) : kind === "flash" ? parseFlash(text) : parseSuica(text);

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
	if (sender === PAY_SENDER && mail.subject.includes("Suica入金") && mail.subject.includes("完了")) {
		return "suica";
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
	const date = SUICA_DATE.exec(text)?.[1];
	const amount = SUICA_AMOUNT.exec(text)?.[1];
	return date && amount ? [{ date: toIsoDate(date), merchant: "Suicaチャージ", amount: toAmount(amount) }] : [];
}

function toIsoDate(value: string): string {
	return value.replaceAll("/", "-");
}

function toAmount(value: string): number {
	return Number(value.replaceAll(",", "").replace("−", "-"));
}

/** HTML のタグを落とし、空白の連続を1つにまとめる。表のセル同士がくっつかないようタグは空白に置き換える。 */
function toPlainText(body: string): string {
	return body
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<(style|script|head|title)\b[\s\S]*?<\/\1>/gi, " ")
		.replace(/<[^>]*>/g, " ")
		.replace(/&(#x[\da-f]{1,6}|#\d{1,7}|[a-z]+);/gi, decodeEntity)
		.replace(/(?:\s|\u200b|\u200c|\u200d|\ufeff)+/g, " ");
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
