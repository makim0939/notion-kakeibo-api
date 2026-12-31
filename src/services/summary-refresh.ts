import type { Bindings } from "../env";
import { currentMonthInJst, monthRange, nowInJst, previousMonth } from "../lib/date";
import { describeError, log } from "../lib/log";
import type { MonthlyExpense } from "../types/expense";
import type { ExpenseBreakdown } from "./expense-breakdown";
import { breakdownExpenses } from "./expense-breakdown";
import { createNotionService } from "./notion";
import type { SummarySectionStatus } from "./notion/summary-section";
import { renderSummaryBlocks } from "./summary-page";

export type SummaryRefreshResult = {
	pageId: string;
	title: string;
	/** YYYY-MM。日付未設定なら null。 */
	month: string | null;
	status: SummarySectionStatus;
	updatedAt: string;
};

type NotionService = ReturnType<typeof createNotionService>;

export function createNotionServiceFromEnv(env: Bindings): NotionService {
	return createNotionService({
		apiKey: env.NOTION_API_KEY,
		databaseId: env.NOTION_DATABASE_ID,
		dataSourceId: env.NOTION_DATASOURCE_ID,
		summaryDataSourceId: env.NOTION_SUMMARY_DATA_SOURCE_ID,
		incomeDataSourceId: env.NOTION_INCOME_DATA_SOURCE_ID,
	});
}

/** サマリページ1枚を最新化する。内容が変わっていなければ書き込まない。 */
export async function refreshSummaryPage(notionService: NotionService, pageId: string): Promise<SummaryRefreshResult> {
	const values = await notionService.fetchSummaryValues(pageId);
	const month = values.date?.slice(0, 7) ?? null;

	// 集計を読む前に張る。ここで補完した分がサマリ側の集計プロパティにも反映される。
	if (month !== null) {
		await linkOrphanExpenses(notionService, month, pageId);
		await focusExpenseView(notionService, pageId, month);
	}

	const income = await sumIncomes(notionService, month);
	const { breakdown, cardRecordedUntil } = await loadExpenses(notionService, month);
	const updatedAt = nowInJst();
	const { status } = await notionService.replaceSummarySection(
		pageId,
		renderSummaryBlocks({ ...values, income: income ?? values.income }, breakdown, updatedAt, cardRecordedUntil),
	);

	return { pageId, title: values.title, month, status, updatedAt };
}

/**
 * リレーションが空の支出を、その月のサマリページに繋ぐ。
 *
 * ショートカット経由の登録は自動で繋がるが、Notion で直接入力した分は繋がらない。
 * 繋がっていない支出はサマリ側の集計プロパティから漏れるので、ここで補完する。
 * 失敗してもサマリ本文は出せるため、握りつぶして続行する。
 */
async function linkOrphanExpenses(notionService: NotionService, month: string, summaryPageId: string): Promise<void> {
	try {
		const result = await notionService.linkExpensesToSummary(month, summaryPageId);
		if (result.linked > 0 || result.failed > 0) {
			log("info", "expenses_linked", { month, ...result });
		}
	} catch (error) {
		log("warn", "expense_link_unavailable", { month, ...describeError(error) });
	}
}

/**
 * ページ内の支出リンクドビューを、その月だけに絞る。
 *
 * グルーピング・ソート・合計の計算はテンプレート側の設定をそのまま使い、
 * Notion のテンプレートでは表現できない「その月だけ」の条件だけをここで足す。
 * ビューが無いページ（テンプレート更新前に作った月など）もあるため、
 * 見つからなくてもサマリ本文の生成は続ける。
 */
async function focusExpenseView(notionService: NotionService, pageId: string, month: string): Promise<void> {
	try {
		const status = await notionService.updateExpenseViewForMonth(pageId, month);
		if (status !== "unchanged") {
			log("info", "expense_view_filtered", { month, pageId, status });
		}
	} catch (error) {
		log("warn", "expense_view_unavailable", { month, pageId, ...describeError(error) });
	}
}

/**
 * その月の収入を合計する。
 * サマリの「総収入」（ロールアップ）は、API から読むと収入が入っていても 0 になることがあるので、収入の行から求める。
 */
async function sumIncomes(notionService: NotionService, month: string | null): Promise<number | null> {
	if (month === null) {
		return null;
	}
	try {
		const { start, endExclusive } = monthRange(month);
		const incomes = await notionService.queryIncomes(start, endExclusive);
		return incomes.reduce((sum, { amount }) => sum + (amount ?? 0), 0);
	} catch (error) {
		log("warn", "incomes_unavailable", { month, ...describeError(error) });
		return null;
	}
}

/**
 * カテゴリ別集計と明細のもとになる支出を読む。
 * 前月分も読むのはカテゴリごとの増減を出すため。
 * ここで失敗しても資産推移などは出せるので、握りつぶして null を返す。
 */
async function loadExpenses(
	notionService: NotionService,
	month: string | null,
): Promise<{ breakdown: ExpenseBreakdown | null; cardRecordedUntil: string | null }> {
	if (month === null) {
		return { breakdown: null, cardRecordedUntil: null };
	}
	try {
		const [current, previous] = await Promise.all([
			notionService.queryExpensesInMonth(month),
			notionService.queryExpensesInMonth(previousMonth(month)),
		]);
		return {
			breakdown: breakdownExpenses(current.items, previous.items, current.truncated),
			// 取り込みが止まったことに気づくための表示なので、終わった月には出さない。
			cardRecordedUntil: month === currentMonthInJst() ? latestCardRecord(current.items) : null,
		};
	} catch (error) {
		log("warn", "expense_breakdown_unavailable", { month, ...describeError(error) });
		return { breakdown: null, cardRecordedUntil: null };
	}
}

/** メール・通知・タッチ決済から自動で記録した支出のうち、最も新しい日付。 */
export function latestCardRecord(expenses: MonthlyExpense[]): string | null {
	const dates = expenses.flatMap(({ date, note }) =>
		date !== null && /^(確定|速報|Suica|通知|タッチ):/m.test(note) ? [date] : [],
	);
	return dates.sort().at(-1) ?? null;
}

/** 指定した月のサマリページを最新化する。ふつうは1枚で、まだ作られていなければ何もしない。 */
export async function refreshMonthSummary(
	notionService: NotionService,
	month: string,
): Promise<SummaryRefreshResult[]> {
	const { start, endExclusive } = monthRange(month);
	const results: SummaryRefreshResult[] = [];
	for (const pageId of await notionService.querySummaryPageIds(start, endExclusive)) {
		results.push(await refreshSummaryPage(notionService, pageId));
	}
	return results;
}
