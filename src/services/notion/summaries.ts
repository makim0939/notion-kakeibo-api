import type { Client } from "@notionhq/client";
import { ACHIEVED_MARK, SUMMARY_PROPERTY, type SummaryValues } from "../../types/summary";
import type { RecordedIncome, SummaryAssets } from "../monthly-input";
import type { SummaryPageLink, UnlinkedIncome } from "../monthly-upkeep";
import { extractDateStart, extractTitle, fetchDataSourcePages, isRecord, readNumber } from "./query";

export async function fetchSummaryIdByDate(notion: Client, dataSourceId: string, date: Date): Promise<string | null> {
	const year = date.getFullYear();
	const month = date.getMonth() + 1;
	const startDate = `${year}-${String(month).padStart(2, "0")}-01`;
	const endDate = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, "0")}-01`;
	const pages = await fetchDataSourcePages(notion, {
		data_source_id: dataSourceId,
		filter: {
			and: [
				{
					property: "日付",
					date: {
						on_or_after: startDate,
					},
				},
				{
					property: "日付",
					date: {
						before: endDate,
					},
				},
			],
		},
		page_size: 1,
	});

	return pages[0]?.id ?? null;
}

/**
 * サマリページの値を読み出す。
 * 取り違えたページに書き込まないよう、月次サマリのデータソース配下かを確認する。
 */
export async function fetchSummaryValues(
	notion: Client,
	pageId: string,
	expectedDataSourceId: string,
): Promise<SummaryValues> {
	const page = await notion.pages.retrieve({ page_id: pageId });

	if (!("properties" in page)) {
		throw new SummaryPageError("summary_page_unavailable", "サマリページを読み取れませんでした。");
	}

	if (!belongsToDataSource(page.parent, expectedDataSourceId)) {
		throw new SummaryPageError("not_a_summary_page", "指定されたページは月次サマリのページではありません。");
	}

	const properties = page.properties;
	const read = (name: string) => readNumber(properties[name]);

	return {
		title: extractTitle(properties[SUMMARY_PROPERTY.title]) ?? "",
		date: extractDateStart(properties[SUMMARY_PROPERTY.date]),
		totalAssets: read(SUMMARY_PROPERTY.totalAssets),
		previousTotalAssets: read(SUMMARY_PROPERTY.previousTotalAssets),
		savings: read(SUMMARY_PROPERTY.savings),
		previousSavings: read(SUMMARY_PROPERTY.previousSavings),
		investment: read(SUMMARY_PROPERTY.investment),
		previousInvestment: read(SUMMARY_PROPERTY.previousInvestment),
		income: read(SUMMARY_PROPERTY.income),
		expense: read(SUMMARY_PROPERTY.expense),
		discretionaryExpense: read(SUMMARY_PROPERTY.discretionaryExpense),
		savingsGoal: read(SUMMARY_PROPERTY.savingsGoal),
		expenseGoal: read(SUMMARY_PROPERTY.expenseGoal),
		investmentGoal: read(SUMMARY_PROPERTY.investmentGoal),
		savingsGoalAchieved: readAchieved(properties[SUMMARY_PROPERTY.savingsGoalAchieved]),
		expenseGoalAchieved: readAchieved(properties[SUMMARY_PROPERTY.expenseGoalAchieved]),
	};
}

/**
 * ページが指定のデータソース配下かを判定する。
 * DB ページの parent は {type:"data_source_id", data_source_id, database_id} で返る。
 * database_id はデータソースIDとは別物なので、data_source_id だけを見る。
 */
function belongsToDataSource(parent: unknown, dataSourceId: string): boolean {
	if (!isRecord(parent) || typeof parent.data_source_id !== "string") {
		return false;
	}
	return parent.data_source_id.replaceAll("-", "") === dataSourceId.replaceAll("-", "");
}

function readAchieved(property: unknown): boolean {
	if (!isRecord(property) || property.type !== "formula" || !isRecord(property.formula)) {
		return false;
	}
	return property.formula.string === ACHIEVED_MARK;
}

/** サマリ更新で想定内の失敗を表す。 */
export class SummaryPageError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "SummaryPageError";
	}
}

/** 指定期間に「日付」が入る月次サマリページのIDを新しい順に返す。 */
export async function querySummaryPageIds(
	notion: Client,
	dataSourceId: string,
	from: string,
	toExclusive: string,
): Promise<string[]> {
	const pages = await fetchDataSourcePages(notion, {
		data_source_id: dataSourceId,
		filter: {
			and: [
				{ property: SUMMARY_PROPERTY.date, date: { on_or_after: from } },
				{ property: SUMMARY_PROPERTY.date, date: { before: toExclusive } },
			],
		},
		sorts: [{ property: SUMMARY_PROPERTY.date, direction: "descending" }],
	});

	return pages.map((page) => page.id);
}

/** 収入DBから月次サマリへのリレーション。 */
export const INCOME_SUMMARY_PROPERTY = "家計簿";

/** 期間内の月次サマリページを、「前月サマリ」が張られているかとともに返す。 */
export async function querySummaryPageLinks(
	notion: Client,
	dataSourceId: string,
	from: string,
	toExclusive: string,
): Promise<SummaryPageLink[]> {
	const pages = await fetchDataSourcePages(notion, {
		data_source_id: dataSourceId,
		filter: {
			and: [
				{ property: SUMMARY_PROPERTY.date, date: { on_or_after: from } },
				{ property: SUMMARY_PROPERTY.date, date: { before: toExclusive } },
			],
		},
	});

	return pages.flatMap((page) => {
		const month = extractDateStart(page.properties[SUMMARY_PROPERTY.date])?.slice(0, 7);
		const previous = page.properties[SUMMARY_PROPERTY.previousSummary];
		if (!month || previous?.type !== "relation") return [];
		return [{ pageId: page.id, month, hasPrevious: previous.relation.length > 0 }];
	});
}

/** 期間内の収入のうち、月次サマリに繋がっていないものを返す。 */
export async function queryUnlinkedIncomes(
	notion: Client,
	dataSourceId: string,
	from: string,
	toExclusive: string,
): Promise<UnlinkedIncome[]> {
	const pages = await fetchDataSourcePages(notion, {
		data_source_id: dataSourceId,
		filter: {
			and: [
				{ property: "日付", date: { on_or_after: from } },
				{ property: "日付", date: { before: toExclusive } },
				{ property: INCOME_SUMMARY_PROPERTY, relation: { is_empty: true } },
			],
		},
	});

	return pages.flatMap((page) => {
		const month = extractDateStart(page.properties.日付)?.slice(0, 7);
		return month ? [{ pageId: page.id, month }] : [];
	});
}

/** 期間内の月次サマリページの、貯金と投資の残高を返す。 */
export async function querySummaryAssets(
	notion: Client,
	dataSourceId: string,
	from: string,
	toExclusive: string,
): Promise<SummaryAssets[]> {
	const pages = await fetchDataSourcePages(notion, {
		data_source_id: dataSourceId,
		filter: {
			and: [
				{ property: SUMMARY_PROPERTY.date, date: { on_or_after: from } },
				{ property: SUMMARY_PROPERTY.date, date: { before: toExclusive } },
			],
		},
	});

	return pages.flatMap((page) => {
		const month = extractDateStart(page.properties[SUMMARY_PROPERTY.date])?.slice(0, 7);
		if (!month) return [];
		return [
			{
				pageId: page.id,
				month,
				savings: readNumber(page.properties[SUMMARY_PROPERTY.savings]),
				investment: readNumber(page.properties[SUMMARY_PROPERTY.investment]),
			},
		];
	});
}

export async function updateSummaryAssets(
	notion: Client,
	pageId: string,
	{ savings, investment }: { savings?: number | null; investment?: number | null },
): Promise<void> {
	await notion.pages.update({
		page_id: pageId,
		properties: {
			...(savings === undefined ? {} : { [SUMMARY_PROPERTY.savings]: { number: savings } }),
			...(investment === undefined ? {} : { [SUMMARY_PROPERTY.investment]: { number: investment } }),
		},
	});
}

/** 期間内の収入を返す。金額がまだ空の行も含む。 */
export async function queryIncomes(
	notion: Client,
	dataSourceId: string,
	from: string,
	toExclusive: string,
): Promise<RecordedIncome[]> {
	const pages = await fetchDataSourcePages(notion, {
		data_source_id: dataSourceId,
		filter: {
			and: [
				{ property: "日付", date: { on_or_after: from } },
				{ property: "日付", date: { before: toExclusive } },
			],
		},
	});

	return pages.flatMap((page) => {
		const month = extractDateStart(page.properties.日付)?.slice(0, 7);
		if (!month) return [];
		return [
			{
				pageId: page.id,
				month,
				name: extractTitle(page.properties.名前) ?? "",
				amount: readNumber(page.properties.金額),
			},
		];
	});
}

export async function createIncome(
	notion: Client,
	dataSourceId: string,
	{ name, amount, date }: { name: string; amount: number; date: string },
	summaryPageId: string,
): Promise<void> {
	await notion.pages.create({
		parent: { type: "data_source_id", data_source_id: dataSourceId },
		properties: {
			名前: { title: [{ text: { content: name } }] },
			金額: { number: amount },
			日付: { date: { start: date } },
			[INCOME_SUMMARY_PROPERTY]: { relation: [{ id: summaryPageId }] },
		},
	});
}
