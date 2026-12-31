import { addDays, isValidDate, monthRange, todayInJst } from "../lib/date";
import type { MonthlyInputStore } from "./monthly-input";
import { type PaymentMail, PaymentMailFormatError, toPlainText } from "./payment-mail";

const SENDER = "service@rakuten-sec.co.jp";
/** 月末の知らせ。「投信基準価額下落メール」は、値下がりした銘柄の分しか載らないので読まない。 */
const SUBJECT = "投信基準価額メール";

const TOTAL = /時価評価額合計 ?【円】 ?([\d,]+)/;
const AS_OF = /基準価額は ?(\d{1,2})月(\d{1,2})日時点/;

/** 月末の営業日とみなす、月の終わりからの日数。連休があっても収まる幅にしている。 */
const MONTH_END_DAYS = 6;

export type InvestmentMail = {
	/** YYYY-MM-DD。評価額の基準日。 */
	date: string;
	amount: number;
};

/** 楽天証券の月末のメールから、投資信託の評価額の合計を読む。ほかのメールと、月の途中の知らせは null。 */
export function parseInvestmentMail(
	mail: Pick<PaymentMail, "from" | "subject" | "body">,
	receivedAt: Date,
): InvestmentMail | null {
	const sender = (/<([^>]+)>/.exec(mail.from)?.[1] ?? mail.from).trim().toLowerCase();
	if (sender !== SENDER || mail.subject.trim() !== SUBJECT) {
		return null;
	}

	const text = toPlainText(mail.body);
	const total = TOTAL.exec(text)?.[1];
	const [, month, day] = AS_OF.exec(text) ?? [];
	if (!total || !month || !day) {
		throw new PaymentMailFormatError("no total or date found in investment mail");
	}

	// 年は載っていない。元日に届く12月末の知らせは、前の年のもの。
	const received = todayInJst(receivedAt);
	const monthDay = `${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
	const year = Number(received.slice(0, 4)) - (monthDay > received.slice(5) ? 1 : 0);
	const date = `${year}-${monthDay}`;
	if (!isValidDate(date)) {
		throw new PaymentMailFormatError("invalid date in investment mail");
	}

	if (addDays(date, MONTH_END_DAYS).startsWith(date.slice(0, 7))) {
		return null;
	}
	return { date, amount: Number(total.replaceAll(",", "")) };
}

export type InvestmentImportResult = { status: "imported" | "skipped" | "waiting"; summaryPageId: string | null };

/** 評価額を、その月のサマリの投資に入れる。入力済みの金額は変えない。サマリがまだなければ待つ。 */
export async function importInvestmentMail(
	store: Pick<MonthlyInputStore, "querySummaryAssets" | "updateSummaryAssets">,
	{ date, amount }: InvestmentMail,
): Promise<InvestmentImportResult> {
	const { start, endExclusive } = monthRange(date.slice(0, 7));
	const [summary] = await store.querySummaryAssets(start, endExclusive);
	if (!summary) {
		return { status: "waiting", summaryPageId: null };
	}
	if (summary.investment !== null) {
		return { status: "skipped", summaryPageId: summary.pageId };
	}
	await store.updateSummaryAssets(summary.pageId, { investment: amount });
	return { status: "imported", summaryPageId: summary.pageId };
}
