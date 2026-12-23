import { currentMonthInJst, monthRange, previousMonth } from "../lib/date";
import type { RecordedExpense } from "../types/expense";
import { UNCATEGORIZED } from "../types/expense";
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
	updateSummaryAssets(pageId: string, assets: { savings?: number | null; investment?: number | null }): Promise<void>;
	updateIncomeAmount(pageId: string, amount: number | null): Promise<void>;
	/** 未分類と PayPay 払いの支出。 */
	queryExpensesToReview(from: string, toExclusive: string): Promise<RecordedExpense[]>;
	createIncome(income: { name: string; amount: number; date: string }, summaryPageId: string): Promise<void>;
};

type MonthlyAmounts = {
	salary: number | null;
	bonus: number | null;
	savings: number | null;
	investment: number | null;
};

export type MonthlyStatus = MonthlyAmounts & {
	month: string;
	/** 前の月の金額。打ち間違いに気づくための目安として画面に出す。 */
	previous: MonthlyAmounts | null;
	/** カテゴリが未分類の件数。 */
	uncategorized: number;
	/** PayPay の履歴を取り込んだ最後の支払いの日。なければ null。 */
	payPayUntil: string | null;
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
	// いちばん古い月にも前の月の金額を出せるよう、1ヶ月多く読む。
	for (let i = 0; i < LISTED_MONTHS; i += 1) {
		oldest = previousMonth(oldest);
	}
	const from = monthRange(oldest).start;
	const toExclusive = monthRange(thisMonth).endExclusive;
	const [assets, incomes, expenses] = await Promise.all([
		store.querySummaryAssets(from, toExclusive),
		store.queryIncomes(from, toExclusive),
		store.queryExpensesToReview(from, toExclusive),
	]);

	const amountOf = (month: string, kind: IncomeKind) =>
		incomes.find((income) => income.month === month && income.name === INCOME_NAMES[kind])?.amount ?? null;

	const amounts = new Map<string, MonthlyAmounts>(
		assets.map(({ month, savings, investment }) => [
			month,
			{ salary: amountOf(month, "salary"), bonus: amountOf(month, "bonus"), savings, investment },
		]),
	);

	return [...amounts]
		.sort(([a], [b]) => b.localeCompare(a))
		.filter(([month]) => month !== oldest)
		.map(([month, values]) => {
			const inMonth = expenses.filter(({ date }) => date.startsWith(month));
			return {
				month,
				...values,
				previous: amounts.get(previousMonth(month)) ?? null,
				// 0円は請求されなかったもので、分類しなくてよい。
				uncategorized: inMonth.filter(({ category, amount }) => category === UNCATEGORIZED && amount !== 0).length,
				payPayUntil:
					inMonth
						.filter(({ note }) => /^PayPay:/m.test(note))
						.map(({ date }) => date)
						.sort()
						.at(-1) ?? null,
			};
		});
}

/**
 * 入力された金額を書き込み、その月のサマリページのIDを返す。
 * 同じ月の給料・賞与の行があれば金額だけを直し、なければ作る。null は金額を空欄に戻す。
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
		} else if (amount !== null) {
			await store.createIncome({ name, amount, date: `${input.month}-${PAYDAY}` }, summary.pageId);
		}
	}

	return summary.pageId;
}
