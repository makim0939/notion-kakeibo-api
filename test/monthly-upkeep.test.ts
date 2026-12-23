import { describe, expect, it } from "vitest";
import type { MonthlyUpkeepStore, SummaryPageLink, UnlinkedIncome } from "../src/services/monthly-upkeep";
import { runMonthlyUpkeep } from "../src/services/monthly-upkeep";

const NOW = new Date("2027-01-05T00:30:00Z");

function fakeStore(options: { pages: SummaryPageLink[]; incomes?: UnlinkedIncome[]; edited?: string[] }) {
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
		expect(await runMonthlyUpkeep(store, NOW)).toEqual({ previousLinked: 1, incomesLinked: 2, stalePageId: null });
		expect(links).toEqual(["2027-01→2026-12", "給料→2026-12", "賞与→2027-01"]);
	});

	it("収入を読めなくても、過去の月の作り直しは続ける", async () => {
		const { store } = fakeStore({ pages: [page("2026-10", true)], edited: ["2026-10", "2026-10"] });
		expect(await runMonthlyUpkeep(store, NOW)).toEqual({
			previousLinked: 0,
			incomesLinked: 0,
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
