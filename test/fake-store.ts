import type { MailImportStore } from "../src/services/mail-import";
import type { CategoryHistoryRecord, RecordedExpense } from "../src/types/expense";

export function fakeStore(initial: Partial<RecordedExpense>[] = [], history: CategoryHistoryRecord[] = []) {
	const rows: RecordedExpense[] = initial.map((expense, index) => ({
		pageId: `p${index}`,
		name: "手入力",
		amount: 0,
		category: "日用・食費",
		date: "2026-12-06",
		paymentMethod: "カード",
		note: "",
		...expense,
	}));
	let failAfter = Number.POSITIVE_INFINITY;
	const store: MailImportStore = {
		queryRecordedExpenses: async (from, to, name) =>
			rows
				.filter((expense) => expense.date >= from && expense.date < to && (name === undefined || expense.name === name))
				.map((expense) => ({ ...expense })),
		fetchExpenseCategoryRecords: async () => history,
		fetchSummaryIdByDate: async () => null,
		createExpensePage: async (expense) => {
			if (failAfter-- <= 0) throw new Error("notion down");
			const pageId = `new${rows.length}`;
			rows.push({ ...expense, pageId, category: expense.category ?? "", note: expense.note ?? "" });
			return { id: pageId };
		},
		updateExpensePage: async (pageId, patch) => {
			Object.assign(rows.find((expense) => expense.pageId === pageId) ?? {}, patch);
		},
	};
	return {
		store,
		rows,
		failAfter: (count: number) => {
			failAfter = count;
		},
	};
}
