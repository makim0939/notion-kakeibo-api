import { currentMonthInJst, monthRange, previousMonth } from "../lib/date";
import type { MonthlyInput } from "../validators/monthly";

/** 収入DBに登録する名前。手で登録してきた名前に合わせている。 */
export const INCOME_NAMES = { salary: "給料", bonus: "賞与" } as const;

export type IncomeKind = keyof typeof INCOME_NAMES;

export type SummaryAssets = {
	pageId: string;
	/** YYYY-MM。 */
	month: string;
	savings: number | null;
	investment: number | null;
};

export type RecordedIncome = {
	pageId: string;
	/** YYYY-MM。 */
	month: string;
	name: string;
	amount: number | null;
};

/** 月次の入力に必要な Notion の操作。テストで差し替えられるように絞っている。 */
export type MonthlyInputStore = {
	querySummaryAssets(from: string, toExclusive: string): Promise<SummaryAssets[]>;
	queryIncomes(from: string, toExclusive: string): Promise<RecordedIncome[]>;
	updateSummaryAssets(pageId: string, assets: { savings?: number; investment?: number }): Promise<void>;
	updateIncomeAmount(pageId: string, amount: number): Promise<void>;
	createIncome(income: { name: string; amount: number; date: string }, summaryPageId: string): Promise<void>;
};

export type MonthlyStatus = {
	month: string;
	salary: number | null;
	bonus: number | null;
	savings: number | null;
	investment: number | null;
};

export class MonthlyInputError extends Error {
	constructor(
		readonly code: "summary_not_found" | "ambiguous_income",
		message: string,
	) {
		super(message);
		this.name = "MonthlyInputError";
	}
}

/** 入力画面に出す月数。 */
const LISTED_MONTHS = 3;

/** 給料日の目安。実際の日付はわからないので、新しく作るときだけこの日にする。 */
const PAYDAY = "20";

/** 今月までの直近の月について、入力済みの金額を新しい順に返す。 */
export async function fetchMonthlyStatus(store: MonthlyInputStore, now: Date = new Date()): Promise<MonthlyStatus[]> {
	const thisMonth = currentMonthInJst(now);
	let oldest = thisMonth;
	for (let i = 1; i < LISTED_MONTHS; i += 1) {
		oldest = previousMonth(oldest);
	}
	const from = monthRange(oldest).start;
	const toExclusive = monthRange(thisMonth).endExclusive;
	const [assets, incomes] = await Promise.all([
		store.querySummaryAssets(from, toExclusive),
		store.queryIncomes(from, toExclusive),
	]);

	const amountOf = (month: string, kind: IncomeKind) =>
		incomes.find((income) => income.month === month && income.name === INCOME_NAMES[kind])?.amount ?? null;

	return assets
		.sort((a, b) => b.month.localeCompare(a.month))
		.map(({ month, savings, investment }) => ({
			month,
			salary: amountOf(month, "salary"),
			bonus: amountOf(month, "bonus"),
			savings,
			investment,
		}));
}

/**
 * 入力された金額を書き込み、その月のサマリページのIDを返す。
 * 同じ月の給料・賞与の行があれば金額だけを直し、なければ作る。
 */
export async function saveMonthlyInput(store: MonthlyInputStore, input: MonthlyInput): Promise<string> {
	const { start, endExclusive } = monthRange(input.month);
	const [summary] = await store.querySummaryAssets(start, endExclusive);
	if (!summary) {
		throw new MonthlyInputError("summary_not_found", "この月のサマリページがまだありません。");
	}

	// 書き始める前に、書き込み先が1つに決まることを確かめる。
	const incomes = await store.queryIncomes(start, endExclusive);
	const targets = (["salary", "bonus"] as const).flatMap((kind) => {
		const amount = input[kind];
		if (amount === undefined) return [];
		const name = INCOME_NAMES[kind];
		const rows = incomes.filter((income) => income.name === name);
		if (rows.length > 1) {
			throw new MonthlyInputError("ambiguous_income", `この月の「${name}」が複数あります。Notion で直してください。`);
		}
		return [{ name, amount, pageId: rows[0]?.pageId }];
	});

	if (input.savings !== undefined || input.investment !== undefined) {
		await store.updateSummaryAssets(summary.pageId, { savings: input.savings, investment: input.investment });
	}
	for (const { name, amount, pageId } of targets) {
		if (pageId) {
			await store.updateIncomeAmount(pageId, amount);
		} else {
			await store.createIncome({ name, amount, date: `${input.month}-${PAYDAY}` }, summary.pageId);
		}
	}

	return summary.pageId;
}
