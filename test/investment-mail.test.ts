import { describe, expect, it } from "vitest";
import { importInvestmentMail, parseInvestmentMail } from "../src/services/investment-mail";
import type { SummaryAssets } from "../src/services/monthly-input";

// 実際のメールの並びに合わせた、架空の金額。
const body = (asOf: string) =>
	`<p>基準価額のお知らせ</p><table><tr><td>時価評価額合計【円】</td><td>123,456</td></tr><tr><td>評価損益額合計【円】</td><td>+3,456</td></tr></table><table><tr><td>テスト投信</td><td>37,000</td><td>100,000<br>（27,027）</td></tr></table><p>・基準価額は${asOf}時点の数値を表示しております。</p>`;
const mail = (asOf: string, subject = "投信基準価額メール") => ({
	from: "楽天証券からのお知らせ <service@rakuten-sec.co.jp>",
	subject,
	body: body(asOf),
});

describe("parseInvestmentMail", () => {
	it.each([
		["12月30日", "2026-12-30T21:00:00Z", "2026-12-30"],
		["12月30日", "2026-12-31T21:00:00Z", "2026-12-30"],
		["11月30日", "2026-11-30T21:00:00Z", "2026-11-30"],
	])("%s 時点の合計を、%s に受け取る", (asOf, receivedAt, date) => {
		expect(parseInvestmentMail(mail(asOf), new Date(receivedAt))).toEqual({ date, amount: 123456 });
	});

	it("値下がりの知らせ、月の途中の知らせ、ほかの差出人は読まない", () => {
		const at = new Date("2026-12-30T21:00:00Z");
		expect(parseInvestmentMail(mail("12月30日", "投信基準価額下落メール"), at)).toBeNull();
		expect(parseInvestmentMail(mail("12月15日"), at)).toBeNull();
		expect(parseInvestmentMail({ ...mail("12月30日"), from: "x@example.com" }, at)).toBeNull();
	});

	it("合計が見当たらなければ、書式の変更として知らせる", () => {
		expect(() => parseInvestmentMail({ ...mail("12月30日"), body: "<p>詳しくはこちら</p>" }, new Date())).toThrow();
	});
});

describe("importInvestmentMail", () => {
	const run = async (assets: SummaryAssets[]) => {
		const writes: unknown[] = [];
		const result = await importInvestmentMail(
			{
				querySummaryAssets: async () => assets,
				updateSummaryAssets: async (pageId, values) => void writes.push([pageId, values]),
			},
			{ date: "2026-12-30", amount: 123456 },
		);
		return { status: result.status, writes };
	};
	const summary = { pageId: "s", month: "2026-12", savings: null };

	it("空欄なら入れ、入力済みなら変えず、サマリがなければ待つ", async () => {
		expect(await run([{ ...summary, investment: null }])).toEqual({
			status: "imported",
			writes: [["s", { investment: 123456 }]],
		});
		expect(await run([{ ...summary, investment: 0 }])).toEqual({ status: "skipped", writes: [] });
		expect(await run([])).toEqual({ status: "waiting", writes: [] });
	});
});
