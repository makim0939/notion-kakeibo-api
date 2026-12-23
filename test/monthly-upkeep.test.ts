import { describe, expect, it } from "vitest";
import type { MonthlyUpkeepStore, SummaryPageLink, UnlinkedIncome } from "../src/services/monthly-upkeep";
import { categorizeLearnedExpenses, findRecurringExpenses, runMonthlyUpkeep } from "../src/services/monthly-upkeep";
import type { RecordedExpense } from "../src/types/expense";

const NOW = new Date("2027-01-05T00:30:00Z");

function fakeStore(options: {
	pages: SummaryPageLink[];
	incomes?: UnlinkedIncome[];
	edited?: string[];
	recorded?: RecordedExpense[];
}) {
	const links: string[] = [];
	const store: MonthlyUpkeepStore = {
		querySummaryPageLinks: async (from, to) =>
			options.pages.filter(({ month }) => `${month}-01` >= from && `${month}-01` < to),
		linkPreviousSummary: async (pageId, previousPageId) => void links.push(`${pageId}→${previousPageId}`),
		queryUnlinkedIncomes: async () => {
			if (!options.incomes) throw new Error("no access");
			return options.incomes;
		},
		linkIncomeToSummary: async (pageId, summaryPageId) => void links.push(`${pageId}→${summaryPageId}`),
		queryExpenseMonthsEditedSince: async () => options.edited ?? [],
		queryRecordedExpenses: async (from, to) => (options.recorded ?? []).filter(({ date }) => date >= from && date < to),
		createExpensePage: async (expense, summaryPageId) =>
			void links.push(`${expense.date} ${expense.name} ${expense.amount}→${summaryPageId}`),
	};
	return { store, links };
}

const page = (month: string, hasPrevious = false): SummaryPageLink => ({ pageId: month, month, hasPrevious });

describe("runMonthlyUpkeep", () => {
	it("年をまたいでも前月サマリと収入を繋ぎ、張り済みと相手のない月には触れない", async () => {
		const { store, links } = fakeStore({
			pages: [page("2026-11"), page("2026-12", true), page("2027-01")],
			incomes: [
				{ pageId: "給料", month: "2026-12" },
				{ pageId: "賞与", month: "2027-01" },
			],
		});
		expect(await runMonthlyUpkeep(store, NOW)).toEqual({
			previousLinked: 1,
			incomesLinked: 2,
			recurringCreated: 0,
			stalePageId: null,
		});
		expect(links).toEqual(["2027-01→2026-12", "給料→2026-12", "賞与→2027-01"]);
	});

	it("収入を読めなくても、過去の月の作り直しは続ける", async () => {
		const { store } = fakeStore({ pages: [page("2026-10", true)], edited: ["2026-10", "2026-10"] });
		expect(await runMonthlyUpkeep(store, NOW)).toEqual({
			previousLinked: 0,
			incomesLinked: 0,
			recurringCreated: 0,
			stalePageId: "2026-10",
		});
	});

	it("過去の月が複数あれば、実行のたびに順番に選ぶ", async () => {
		const { store } = fakeStore({
			pages: [page("2026-09", true), page("2026-10", true)],
			incomes: [],
			edited: ["2026-10", "2026-09"],
		});
		const pick = async (time: string) => (await runMonthlyUpkeep(store, new Date(time))).stalePageId;
		expect(await pick("2027-01-05T00:30:00Z")).toBe("2026-09");
		expect(await pick("2027-01-05T01:30:00Z")).toBe("2026-10");
	});
});

describe("毎月同じ現金の支払い", () => {
	const paid = (date: string, name = "家賃", amount = 50000, paymentMethod = "現金"): RecordedExpense => ({
		pageId: date + name,
		date,
		name,
		amount,
		paymentMethod,
		category: "居住費",
		note: "",
	});
	const rents = ["2026-10-27", "2026-11-27", "2026-12-27"].map((date) => paid(date));

	it("3ヶ月続いた支払いを、同じ日に決まった時刻だけ登録する", async () => {
		const { store, links } = fakeStore({ pages: [page("2027-01", true)], incomes: [], recorded: rents });
		expect((await runMonthlyUpkeep(store, new Date("2027-01-27T00:30:00Z"))).recurringCreated).toBe(1);
		expect((await runMonthlyUpkeep(store, new Date("2027-01-27T01:30:00Z"))).recurringCreated).toBe(0);
		expect(links).toEqual(["2027-01-27 家賃 50000→2027-01"]);
	});

	it("日・金額・支払い方法が揃わないものと、今月すでにあるものは登録しない", () => {
		const today = "2027-01-27";
		expect(findRecurringExpenses(rents, today)).toHaveLength(1);
		expect(findRecurringExpenses(rents, "2027-01-26")).toEqual([]);
		expect(findRecurringExpenses(rents.slice(1), today)).toEqual([]);
		expect(findRecurringExpenses([...rents.slice(1), paid("2026-10-27", "家賃", 49000)], today)).toEqual([]);
		expect(findRecurringExpenses([...rents.slice(1), paid("2026-10-27", "家賃", 50000, "カード")], today)).toEqual([]);
		expect(findRecurringExpenses([...rents, paid("2027-01-25", "家賃", 51000)], today)).toEqual([]);
	});
});

describe("未分類の付け直し", () => {
	it("同じ名前・同じ店が分類されたものだけに反映する", async () => {
		const expense = (name: string, note: string): RecordedExpense => ({
			pageId: name,
			name,
			note,
			amount: 100,
			category: "未分類",
			date: "2026-12-13",
			paymentMethod: "カード",
		});
		const updated: unknown[] = [];
		const count = await categorizeLearnedExpenses(
			{
				queryUncategorizedExpenses: async () => [
					expense("損害保険ジャパン 保険料", "速報:a#1\n確定:b#1 損害保険ジャパン 保険料"),
					expense("PayPay送金 A", "PayPay:1 PayPay送金 A"),
					expense("Amazon", "確定:c#1 AMAZON.CO.JP"),
					expense("昼ごはんパン屋", ""),
				],
				fetchExpenseCategoryRecords: async () => [
					{ 名前: "ちょいのり保険", カテゴリ: "遊び費", 照合キー: "確定:d#1 損害保険ジャパン 保険料" },
					{ 名前: "PayPay送金 A", カテゴリ: "生活費", 照合キー: "" },
					{ 名前: "Amazon", カテゴリ: "生活費", 照合キー: "確定:e#1 AMAZON.CO.JP" },
					{ 名前: "パン屋", カテゴリ: "日用・食費" },
				],
				updateExpensePage: async (pageId, patch) => void updated.push([pageId, patch]),
			},
			NOW,
		);
		expect(count).toBe(2);
		expect(updated).toEqual([
			["損害保険ジャパン 保険料", { category: "遊び費" }],
			["PayPay送金 A", { category: "生活費" }],
		]);
	});
});
