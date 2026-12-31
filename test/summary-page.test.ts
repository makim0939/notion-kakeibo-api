import { describe, expect, it } from "vitest";
import { renderSummaryBlocks } from "../src/services/summary-page";
import { latestCardRecord } from "../src/services/summary-refresh";
import type { SummaryValues } from "../src/types/summary";

const values: SummaryValues = {
	title: "11月",
	date: "2026-11-01",
	totalAssets: 0,
	previousTotalAssets: 0,
	savings: null,
	previousSavings: null,
	investment: null,
	previousInvestment: null,
	income: 0,
	expense: 1000,
	discretionaryExpense: 500,
	savingsGoal: null,
	expenseGoal: 50000,
	investmentGoal: null,
	savingsGoalAchieved: false,
	expenseGoalAchieved: true,
};

describe("サマリの表示", () => {
	it("入力していない収入と資産は、0円ではなく未入力と出す", () => {
		const text = JSON.stringify(renderSummaryBlocks(values));
		expect(text).toContain("総収入：未入力");
		expect(text).toContain("未入力 → ");
		expect(text).not.toContain("0 円 → ");
		expect(text).not.toContain("カードの記録");
	});

	it("貯金と投資の片方だけが入った月は、総資産を未入力と出す", () => {
		const previous = { previousTotalAssets: 300, previousSavings: 200, previousInvestment: 100 };
		const render = (savings: number | null) =>
			JSON.stringify(
				renderSummaryBlocks({ ...values, ...previous, savings, investment: 150, totalAssets: (savings ?? 0) + 150 }),
			);
		expect(render(null)).not.toContain("-150 円");
		expect(render(250)).toContain("+100 円");
	});

	it("カードの記録がいつまであるかを出す", () => {
		const row = (date: string, note: string) => ({ name: "", amount: 1, category: "", date, note });
		const until = latestCardRecord([
			row("2026-12-22", "Suica:a#1 Suicaチャージ\n速報:b#1"),
			row("2026-12-23", "PayPay:1 店"),
			row("2026-12-24", ""),
		]);
		expect(until).toBe("2026-12-22");
		expect(JSON.stringify(renderSummaryBlocks(values, null, "", until))).toContain("カードの記録：12/22まで");
	});
});
