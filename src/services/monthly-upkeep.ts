import { currentMonthInJst, monthRange, previousMonth, todayInJst } from "../lib/date";
import { describeError, log } from "../lib/log";
import type { CategoryHistoryRecord, ExpensePatch, ExpenseRequest, RecordedExpense } from "../types/expense";
import { buildCategoryIndex, learnedCategory } from "./category";
import { CATEGORY_HISTORY_LIMIT } from "./mail-import";

export type SummaryPageLink = {
	pageId: string;
	/** YYYY-MM。 */
	month: string;
	hasPrevious: boolean;
};

export type UnlinkedIncome = {
	pageId: string;
	/** YYYY-MM。 */
	month: string;
};

/** 月次の整備に必要な Notion の操作。テストで差し替えられるように絞っている。 */
export type MonthlyUpkeepStore = {
	querySummaryPageLinks(from: string, toExclusive: string): Promise<SummaryPageLink[]>;
	linkPreviousSummary(pageId: string, previousPageId: string): Promise<void>;
	queryUnlinkedIncomes(from: string, toExclusive: string): Promise<UnlinkedIncome[]>;
	linkIncomeToSummary(pageId: string, summaryPageId: string): Promise<void>;
	queryExpenseMonthsEditedSince(since: Date, purchasedBefore: string): Promise<string[]>;
	queryRecordedExpenses(from: string, toExclusive: string): Promise<RecordedExpense[]>;
	createExpensePage(expense: ExpenseRequest, summaryPageId: string | null): Promise<unknown>;
};

export type MonthlyUpkeepResult = {
	previousLinked: number;
	incomesLinked: number;
	/** 家賃のような毎月同じ現金の支払いを、自動で登録した件数。 */
	recurringCreated: number;
	/** 本文の作り直しが必要な、前月より前の月のサマリページ。 */
	stalePageId: string | null;
};

/** 毎月同じ支払いを調べる時刻。日本時間の9時と21時台。1回失敗しても、同じ日にもう一度試せる。 */
const RECURRING_HOURS_UTC = [0, 12];

/** この時間内に編集された支出を見て、過去の月のサマリを作り直す。毎時の実行を数回落としても拾える長さ。 */
const EDITED_WITHIN_MS = 3 * 60 * 60 * 1000;

/**
 * 手で張っていたリレーションを補い、作り直しが必要な過去の月を探す。
 *
 * - 「前月サマリ」が空だと、前月の資産も増減も出ない
 * - 収入の「家計簿」が空だと、総収入に入らない
 * - 毎時の更新は今月と前月しか見ないので、それより前の支出が増えても本文に反映されない
 *
 * どれか1つに失敗しても、残りは続ける。
 */
export async function runMonthlyUpkeep(
	store: MonthlyUpkeepStore,
	now: Date = new Date(),
): Promise<MonthlyUpkeepResult> {
	const thisMonth = currentMonthInJst(now);
	const lastMonth = previousMonth(thisMonth);
	const from = monthRange(lastMonth).start;
	const toExclusive = monthRange(thisMonth).endExclusive;

	const pages = await store.querySummaryPageLinks(monthRange(previousMonth(lastMonth)).start, toExclusive);
	const pageIdOf = (month: string) => pages.find((page) => page.month === month)?.pageId ?? null;

	const previousLinked = await attempt("previous_summary_link_failed", 0, async () => {
		let linked = 0;
		for (const page of pages) {
			const previousPageId = pageIdOf(previousMonth(page.month));
			if (!page.hasPrevious && previousPageId !== null) {
				await store.linkPreviousSummary(page.pageId, previousPageId);
				linked += 1;
			}
		}
		return linked;
	});

	const incomesLinked = await attempt("income_link_failed", 0, async () => {
		let linked = 0;
		for (const income of await store.queryUnlinkedIncomes(from, toExclusive)) {
			const summaryPageId = pageIdOf(income.month);
			if (summaryPageId !== null) {
				await store.linkIncomeToSummary(income.pageId, summaryPageId);
				linked += 1;
			}
		}
		return linked;
	});

	const recurringCreated = await attempt("recurring_expense_failed", 0, async () => {
		const today = todayInJst(now);
		if (!RECURRING_HOURS_UTC.includes(now.getUTCHours())) {
			return 0;
		}
		const start = monthRange(previousMonth(previousMonth(lastMonth))).start;
		const due = findRecurringExpenses(await store.queryRecordedExpenses(start, toExclusive), today);
		for (const expense of due) {
			await store.createExpensePage(expense, pageIdOf(thisMonth));
		}
		return due.length;
	});

	const stalePageId = await attempt("stale_summary_lookup_failed", null, async () => {
		const months = await store.queryExpenseMonthsEditedSince(new Date(now.getTime() - EDITED_WITHIN_MS), from);
		if (months.length === 0) {
			return null;
		}
		// 1回に1枚だけ作り直す（呼び出し回数の上限のため）。複数あるときは、実行のたびに順番に回す。
		const month = [...new Set(months)].sort()[now.getUTCHours() % new Set(months).size];
		const { start, endExclusive } = monthRange(month);
		return (await store.querySummaryPageLinks(start, endExclusive))[0]?.pageId ?? null;
	});

	return { previousLinked, incomesLinked, recurringCreated, stalePageId };
}

/** 1回にカテゴリを付け直す件数の上限。残りは次の回に続ける。 */
const MAX_CATEGORIZED = 10;

/**
 * 本人が1件を分類すると、同じ名前・同じ店の未分類の支出にも同じカテゴリを付ける。
 * 登録したあとに分類の手がかりが増えても、過去の支出は未分類のまま残るため。
 */
export async function categorizeLearnedExpenses(
	store: {
		queryUncategorizedExpenses(from: string, toExclusive: string): Promise<RecordedExpense[]>;
		fetchExpenseCategoryRecords(limit: number): Promise<CategoryHistoryRecord[]>;
		updateExpensePage(pageId: string, patch: ExpensePatch): Promise<void>;
	},
	now: Date = new Date(),
): Promise<number> {
	const thisMonth = currentMonthInJst(now);
	const from = monthRange(previousMonth(previousMonth(thisMonth))).start;
	const expenses = await store.queryUncategorizedExpenses(from, monthRange(thisMonth).endExclusive);
	if (expenses.length === 0) {
		return 0;
	}

	const index = buildCategoryIndex(await store.fetchExpenseCategoryRecords(CATEGORY_HISTORY_LIMIT));
	const targets = expenses
		.flatMap((expense) => {
			const category = learnedCategory(expense, index);
			return category === undefined ? [] : [{ pageId: expense.pageId, category }];
		})
		.slice(0, MAX_CATEGORIZED);
	for (const { pageId, category } of targets) {
		await store.updateExpensePage(pageId, { category });
	}
	return targets.length;
}

/**
 * 家賃のように、直近3ヶ月とも同じ日・同じ名前・同じ金額だった現金の支払いを、今日の分として返す。
 * 今月すでに同じ名前の支出があれば、本人が入れたものとみなして何もしない。
 */
export function findRecurringExpenses(recorded: RecordedExpense[], today: string): ExpenseRequest[] {
	const thisMonth = today.slice(0, 7);
	const months = [previousMonth(thisMonth)];
	months.push(previousMonth(months[0]));
	months.push(previousMonth(months[1]));

	const cash = recorded.filter((expense) => expense.paymentMethod === "現金" && expense.amount > 0);
	const due = cash.filter(
		(last) =>
			last.date === `${months[0]}${today.slice(7)}` &&
			months.every((month) =>
				cash.some(
					(expense) =>
						expense.date === `${month}${today.slice(7)}` &&
						expense.name === last.name &&
						expense.amount === last.amount,
				),
			) &&
			!recorded.some((expense) => expense.date.startsWith(thisMonth) && expense.name === last.name),
	);

	return [...new Map(due.map((expense) => [expense.name, expense])).values()].map(({ name, amount, category }) => ({
		name,
		amount,
		category,
		date: today,
		paymentMethod: "現金",
		note: "毎月の自動登録",
	}));
}

async function attempt<T>(event: string, fallback: T, task: () => Promise<T>): Promise<T> {
	try {
		return await task();
	} catch (error) {
		log("warn", event, describeError(error));
		return fallback;
	}
}
