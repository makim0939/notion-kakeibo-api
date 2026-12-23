import { describe, expect, it } from "vitest";
import type { MonthlyInputStore, RecordedIncome, SummaryAssets } from "../src/services/monthly-input";
import { fetchMonthlyStatus, saveMonthlyInput } from "../src/services/monthly-input";
import type { RecordedExpense } from "../src/types/expense";
import { monthlyInputSchema } from "../src/validators/monthly";

function fakeStore(assets: SummaryAssets[], incomes: RecordedIncome[] = [], expenses: RecordedExpense[] = []) {
	const writes: unknown[] = [];
	const within =
		(from: string, to: string) =>
		({ month }: { month: string }) =>
			`${month}-01` >= from && `${month}-01` < to;
	const store: MonthlyInputStore = {
		querySummaryAssets: async (from, to) => assets.filter(within(from, to)),
		queryIncomes: async (from, to) => incomes.filter(within(from, to)),
		queryExpensesToReview: async (from, to) => expenses.filter(({ date }) => date >= from && date < to),
		updateSummaryAssets: async (pageId, values) => void writes.push(["assets", pageId, values]),
		updateIncomeAmount: async (pageId, amount) => void writes.push(["income", pageId, amount]),
		createIncome: async (income, summaryPageId) => void writes.push(["create", income, summaryPageId]),
	};
	return { store, writes };
}

const summary = (month: string, savings: number | null = null): SummaryAssets => ({
	pageId: `s${month}`,
	month,
	savings,
	investment: null,
});

describe("月次の入力", () => {
	it("年をまたいで直近3ヶ月を新しい順に返す", async () => {
		const { store } = fakeStore(
			[summary("2026-10", 1), summary("2026-11", 100), summary("2027-01"), summary("2026-12")],
			[{ pageId: "i", month: "2026-12", name: "給料", amount: 300 }],
		);
		const months = await fetchMonthlyStatus(store, new Date("2027-01-01T00:00:00Z"));
		expect(months.map(({ month }) => month)).toEqual(["2027-01", "2026-12", "2026-11"]);
		expect(months[1]).toEqual({
			month: "2026-12",
			salary: 300,
			bonus: null,
			savings: null,
			investment: null,
			previous: { salary: null, bonus: null, savings: 100, investment: null },
			uncategorized: 0,
			payPayUntil: null,
		});
		expect(months[2]).toMatchObject({ savings: 100, previous: { savings: 1 } });
	});

	it("月ごとに、未分類の件数と PayPay の最後の記録日を返す", async () => {
		const expense = (date: string, category: string, amount: number, note: string): RecordedExpense => ({
			pageId: date,
			name: "店",
			paymentMethod: "PayPay",
			date,
			category,
			amount,
			note,
		});
		const { store } = fakeStore(
			[summary("2026-12"), summary("2026-11")],
			[],
			[
				expense("2026-12-23", "未分類", 100, "PayPay:1 店"),
				expense("2026-12-24", "未分類", 0, "速報:a#1\n速報時の金額 500円"),
				expense("2026-12-07", "日用・食費", 100, "PayPay:2 店"),
				expense("2026-11-30", "未分類", 100, ""),
			],
		);
		const months = await fetchMonthlyStatus(store, new Date("2026-12-24T00:00:00Z"));
		expect(months.map(({ uncategorized, payPayUntil }) => [uncategorized, payPayUntil])).toEqual([
			[1, "2026-12-23"],
			[1, null],
		]);
	});

	it("空文字は金額を空欄に戻し、行がなければ作らない", async () => {
		const { store, writes } = fakeStore(
			[summary("2026-12", 5)],
			[{ pageId: "i", month: "2026-12", name: "給料", amount: 1 }],
		);
		const input = monthlyInputSchema.parse({ month: "2026-12", salary: "", bonus: "", savings: "" });
		await saveMonthlyInput(store, input);
		expect(writes).toEqual([
			["assets", "s2026-12", { savings: null, investment: undefined }],
			["income", "i", null],
		]);
	});

	it("空欄の給料の行には金額を入れ、賞与の行がなければ作る", async () => {
		const { store, writes } = fakeStore(
			[summary("2026-12")],
			[{ pageId: "i", month: "2026-12", name: "給料", amount: null }],
		);
		await saveMonthlyInput(store, { month: "2026-12", salary: 300, bonus: 500, savings: 0 });
		expect(writes).toEqual([
			["assets", "s2026-12", { savings: 0, investment: undefined }],
			["income", "i", 300],
			["create", { name: "賞与", amount: 500, date: "2026-12-20" }, "s2026-12"],
		]);
	});

	it("書き込み先が決まらないときは、何も書かずにエラーにする", async () => {
		const row = { month: "2026-12", name: "給料", amount: null };
		const { store, writes } = fakeStore(
			[summary("2026-12")],
			[
				{ pageId: "a", ...row },
				{ pageId: "b", ...row },
			],
		);
		await expect(saveMonthlyInput(store, { month: "2026-12", salary: 1, savings: 1 })).rejects.toThrow("複数");
		await expect(saveMonthlyInput(store, { month: "2026-11", savings: 1 })).rejects.toThrow("サマリページ");
		expect(writes).toEqual([]);
	});

	it("金額が1つもない・負・存在しない月は受け付けない", () => {
		for (const input of [{ month: "2026-12" }, { month: "2026-12", savings: -1 }, { month: "2026-13", savings: 1 }]) {
			expect(monthlyInputSchema.safeParse(input).success).toBe(false);
		}
	});
});
