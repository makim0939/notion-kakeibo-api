import { type BlockObjectRequest, Client } from "@notionhq/client";
import type { ExpensePatch, ExpenseRequest } from "../types/expense";
import { SUMMARY_PROPERTY } from "../types/summary";
import {
	createExpensePage,
	fetchExpenseCategoryRecords,
	linkExpensesToSummary,
	queryExpenseMonthsEditedSince,
	queryExpensesInMonth,
	queryExpensesToReview,
	queryRecordedExpenses,
	updateExpensePage,
} from "./notion/expenses";
import { setRelation } from "./notion/query";
import {
	createIncome,
	fetchSummaryIdByDate,
	fetchSummaryValues,
	INCOME_SUMMARY_PROPERTY,
	queryIncomes,
	querySummaryAssets,
	querySummaryPageIds,
	querySummaryPageLinks,
	queryUnlinkedIncomes,
	updateSummaryAssets,
} from "./notion/summaries";
import { replaceSummarySection } from "./notion/summary-section";
import { focusViewOnMonth, updateExpenseViewForMonth } from "./notion/views";

/**
 * Notion 呼び出しのタイムアウト。SDK の既定は60秒だが、
 * ショートカット側を待たせ続けないよう短くしている。
 */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * リトライ設定。SDK が 429 と（冪等なメソッドの）5xx を
 * Retry-After 準拠の指数バックオフで再送してくれる。
 * 支出登録の POST は冪等でないため 5xx では再送されず、二重登録が起きない。
 */
const RETRY_OPTIONS = {
	maxRetries: 2,
	initialRetryDelayMs: 300,
	maxRetryDelayMs: 4_000,
};

type NotionServiceConfig = {
	apiKey: string;
	databaseId: string;
	dataSourceId: string;
	summaryDataSourceId: string;
	incomeDataSourceId: string;
};

export function createNotionService(config: NotionServiceConfig) {
	const notion = new Client({
		auth: config.apiKey,
		timeoutMs: REQUEST_TIMEOUT_MS,
		retry: RETRY_OPTIONS,
	});
	const databaseId = config.databaseId;
	const dataSourceId = config.dataSourceId;
	const summaryDataSourceId = config.summaryDataSourceId;

	return {
		createExpensePage: (expense: ExpenseRequest, summaryPageId: string | null) =>
			createExpensePage(notion, databaseId, expense, summaryPageId),
		updateExpensePage: (pageId: string, patch: ExpensePatch) => updateExpensePage(notion, pageId, patch),
		queryRecordedExpenses: (from: string, toExclusive: string, name?: string) =>
			queryRecordedExpenses(notion, dataSourceId, from, toExclusive, name),
		queryUncategorizedExpenses: (from: string, toExclusive: string) =>
			queryExpensesToReview(notion, dataSourceId, from, toExclusive, { includePayPay: false }),
		queryExpensesToReview: (from: string, toExclusive: string) =>
			queryExpensesToReview(notion, dataSourceId, from, toExclusive, { includePayPay: true }),
		fetchExpenseCategoryRecords: (limit: number) => fetchExpenseCategoryRecords(notion, dataSourceId, limit),
		fetchSummaryIdByDate: (date: Date) => fetchSummaryIdByDate(notion, summaryDataSourceId, date),
		fetchSummaryValues: (pageId: string) => fetchSummaryValues(notion, pageId, summaryDataSourceId),
		replaceSummarySection: (pageId: string, blocks: BlockObjectRequest[]) =>
			replaceSummarySection(notion, pageId, blocks),
		queryExpensesInMonth: (month: string) => queryExpensesInMonth(notion, dataSourceId, month),
		linkExpensesToSummary: (month: string, summaryPageId: string) =>
			linkExpensesToSummary(notion, dataSourceId, month, summaryPageId),
		updateExpenseViewForMonth: (summaryPageId: string, month: string) =>
			updateExpenseViewForMonth(notion, dataSourceId, summaryPageId, month),
		focusViewOnMonth: (viewId: string, month: string) => focusViewOnMonth(notion, viewId, month),
		querySummaryPageIds: (from: string, toExclusive: string) =>
			querySummaryPageIds(notion, summaryDataSourceId, from, toExclusive),
		querySummaryPageLinks: (from: string, toExclusive: string) =>
			querySummaryPageLinks(notion, summaryDataSourceId, from, toExclusive),
		linkPreviousSummary: (pageId: string, previousPageId: string) =>
			setRelation(notion, pageId, SUMMARY_PROPERTY.previousSummary, previousPageId),
		queryUnlinkedIncomes: (from: string, toExclusive: string) =>
			queryUnlinkedIncomes(notion, config.incomeDataSourceId, from, toExclusive),
		linkIncomeToSummary: (pageId: string, summaryPageId: string) =>
			setRelation(notion, pageId, INCOME_SUMMARY_PROPERTY, summaryPageId),
		queryExpenseMonthsEditedSince: (since: Date, purchasedBefore: string) =>
			queryExpenseMonthsEditedSince(notion, dataSourceId, since, purchasedBefore),
		querySummaryAssets: (from: string, toExclusive: string) =>
			querySummaryAssets(notion, summaryDataSourceId, from, toExclusive),
		queryIncomes: (from: string, toExclusive: string) =>
			queryIncomes(notion, config.incomeDataSourceId, from, toExclusive),
		updateSummaryAssets: (pageId: string, assets: { savings?: number | null; investment?: number | null }) =>
			updateSummaryAssets(notion, pageId, assets),
		updateIncomeAmount: async (pageId: string, amount: number | null) => {
			await notion.pages.update({ page_id: pageId, properties: { 金額: { number: amount } } });
		},
		createIncome: (income: { name: string; amount: number; date: string }, summaryPageId: string) =>
			createIncome(notion, config.incomeDataSourceId, income, summaryPageId),
	};
}
