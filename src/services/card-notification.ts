import { isValidDate } from "../lib/date";
import { type ParsedPaymentMail, PaymentMailFormatError } from "./payment-mail";

const USED_TITLE = "カードのご利用がありました";
const AMOUNT = /金額 ?: ?([\d,]+) ?円/;
const USED_AT = /日時 ?: ?(\d{4})\/(\d{2})\/(\d{2}) (\d{1,2}):(\d{2})/;

export type CardNotification = {
	/** 通知を見分ける ID。同じ通知が2回届いても増えないよう、利用日時と金額から作る。 */
	id: string;
	charges: ParsedPaymentMail["charges"];
};

/**
 * 楽天カードアプリの利用通知を読む。店名は載っていない。
 * 宣伝や明細確定の通知は null を返す。
 */
export function parseCardNotification(input: { title: string; body: string }): CardNotification | null {
	const text = `${input.title} ${input.body}`.normalize("NFKC").replace(/\s+/g, " ");
	if (!text.includes(USED_TITLE)) {
		return null;
	}

	const amount = Number(AMOUNT.exec(text)?.[1].replaceAll(",", ""));
	const [, year, month, day, hour, minute] = USED_AT.exec(text) ?? [];
	const date = `${year}-${month}-${day}`;
	if (!amount || !isValidDate(date)) {
		throw new PaymentMailFormatError("card notification has no amount or date");
	}

	return {
		id: `${year}${month}${day}${hour.padStart(2, "0")}${minute}-${amount}`,
		charges: [{ date, merchant: null, amount }],
	};
}
