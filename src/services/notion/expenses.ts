import type { Client, PageObjectResponse } from "@notionhq/client";
import { monthRange } from "../../lib/date";
import { describeError, log } from "../../lib/log";
import {
	AWAITING_MERCHANT,
	type CategoryHistoryRecord,
	type ExpensePatch,
	type ExpenseRequest,
	type MonthlyExpense,
	type RecordedExpense,
	UNCATEGORIZED,
} from "../../types/expense";
import {
	extractDateStart,
	extractTitle,
	fetchDataSourcePages,
	hasProperties,
	MAX_PAGES_PER_QUERY,
	NOTION_PAGE_SIZE,
} from "./query";

type NotionCreatePageResponse = {
	id: string;
	url: string | null;
};

/** 自動取り込みの照合キーを書く列。本人のメモと混ざらないよう「備考」とは分けている。 */
const NOTE_PROPERTY = "照合キー";

function noteOf(properties: PageObjectResponse["properties"]): string | null {
	const note = properties[NOTE_PROPERTY];
	return note?.type === "rich_text" ? note.rich_text.map((part) => part.plain_text).join("") : null;
}

const richTextOf = (content: string) => ({ rich_text: content ? [{ text: { content } }] : [] });

export async function createExpensePage(
	notion: Client,
	databaseId: string,
	expense: ExpenseRequest,
	summaryPageId: string | null,
): Promise<NotionCreatePageResponse> {
	const response = await notion.pages.create({
		parent: {
			database_id: databaseId,
		},
		properties: {
			名前: {
				title: [{ text: { content: expense.name } }],
			},
			金額: { number: expense.amount },
			支払い方法: { select: { name: expense.paymentMethod } },
			購入日: { date: { start: expense.date } },
			カテゴリ: { select: { name: expense.category ?? UNCATEGORIZED } },
			...(expense.note ? { [NOTE_PROPERTY]: richTextOf(expense.note) } : {}),
			...(summaryPageId ? { 月次サマリ: { relation: [{ id: summaryPageId }] } } : {}),
		},
	});

	return { id: response.id, url: "url" in response ? response.url : null };
}

/** 登録済みの支出を書き換える。指定しなかった項目には触れない。 */
export async function updateExpensePage(notion: Client, pageId: string, patch: ExpensePatch): Promise<void> {
	await notion.pages.update({
		page_id: pageId,
		properties: {
			...(patch.name === undefined ? {} : { 名前: { title: [{ text: { content: patch.name } }] } }),
			...(patch.amount === undefined ? {} : { 金額: { number: patch.amount } }),
			...(patch.category === undefined ? {} : { カテゴリ: { select: { name: patch.category } } }),
			...(patch.note === undefined ? {} : { [NOTE_PROPERTY]: richTextOf(patch.note) }),
		},
	});
}

/**
 * 期間内の支出を、照合に必要な項目つきで取得する。name を渡すと、その名前の支出だけに絞る。
 * 取りこぼすと二重登録になるため、「照合キー」が読めない・件数が多すぎる場合は
 * 空扱いにせずエラーにする。
 */
export async function queryRecordedExpenses(
	notion: Client,
	dataSourceId: string,
	from: string,
	toExclusive: string,
	name?: string,
): Promise<RecordedExpense[]> {
	const pages = await fetchDataSourcePages(notion, {
		data_source_id: dataSourceId,
		filter: {
			and: [
				{ property: "購入日", date: { on_or_after: from } },
				{ property: "購入日", date: { before: toExclusive } },
				...(name === undefined ? [] : [{ property: "名前", title: { equals: name } }]),
			],
		},
		sorts: [{ property: "購入日", direction: "ascending" }],
	});

	if (pages.length >= NOTION_PAGE_SIZE * MAX_PAGES_PER_QUERY) {
		throw new Error("too many expenses to reconcile");
	}

	return pages.map(toRecordedExpense);
}

/** 期間内の支出のうち、入力画面と未分類の見直しに使うもの（未分類か PayPay 払い）だけを取得する。 */
export async function queryExpensesToReview(
	notion: Client,
	dataSourceId: string,
	from: string,
	toExclusive: string,
	{ includePayPay }: { includePayPay: boolean },
): Promise<RecordedExpense[]> {
	const uncategorized = { property: "カテゴリ", select: { equals: UNCATEGORIZED } };
	const pages = await fetchDataSourcePages(notion, {
		data_source_id: dataSourceId,
		filter: {
			and: [
				{ property: "購入日", date: { on_or_after: from } },
				{ property: "購入日", date: { before: toExclusive } },
				includePayPay
					? { or: [uncategorized, { property: "支払い方法", select: { equals: "PayPay" } }] }
					: uncategorized,
			],
		},
	});
	return pages.map(toRecordedExpense);
}

function toRecordedExpense(page: PageObjectResponse): RecordedExpense {
	const { 名前: name, 金額: amount, カテゴリ: category, 支払い方法: method } = page.properties;
	const date = extractDateStart(page.properties.購入日);
	const note = noteOf(page.properties);

	if (name?.type !== "title" || amount?.type !== "number" || note === null || date === null) {
		throw new Error("expense database schema is not supported: 名前・金額・購入日・照合キー are required");
	}

	return {
		pageId: page.id,
		name: extractTitle(name) ?? "",
		amount: amount.number ?? 0,
		category: category?.type === "select" ? (category.select?.name ?? UNCATEGORIZED) : UNCATEGORIZED,
		date,
		paymentMethod: method?.type === "select" ? (method.select?.name ?? null) : null,
		note,
	};
}

/**
 * カテゴリ学習に使う直近の支出履歴を取得する。
 * DB 全件を舐めると件数の増加に比例して登録が遅くなるため、
 * 購入日の新しい順に必要な件数だけ取得して打ち切る。
 */
export async function fetchExpenseCategoryRecords(
	notion: Client,
	dataSourceId: string,
	limit: number,
): Promise<CategoryHistoryRecord[]> {
	const shape = {
		名前: "title",
		カテゴリ: "select",
	} as const;

	const pages = await fetchDataSourcePages(
		notion,
		{
			data_source_id: dataSourceId,
			filter: {
				and: [UNCATEGORIZED, AWAITING_MERCHANT].map((category) => ({
					property: "カテゴリ",
					select: { does_not_equal: category },
				})),
			},
			sorts: [{ property: "購入日", direction: "descending" }],
		},
		limit,
	);

	return pages.flatMap((page) => {
		if (!hasProperties(page.properties, shape)) return [];

		const name = extractTitle(page.properties.名前);
		if (!name || !page.properties.カテゴリ.select) return [];

		return [
			{
				名前: name,
				カテゴリ: page.properties.カテゴリ.select.name,
				照合キー: noteOf(page.properties) ?? "",
			},
		];
	});
}

/** 指定時刻以降に編集された支出の購入月を返す。purchasedBefore 以降に買ったものは対象外。 */
export async function queryExpenseMonthsEditedSince(
	notion: Client,
	dataSourceId: string,
	since: Date,
	purchasedBefore: string,
): Promise<string[]> {
	const pages = await fetchDataSourcePages(
		notion,
		{
			data_source_id: dataSourceId,
			filter: {
				and: [
					{ timestamp: "last_edited_time", last_edited_time: { on_or_after: since.toISOString() } },
					{ property: "購入日", date: { before: purchasedBefore } },
				],
			},
		},
		NOTION_PAGE_SIZE,
	);

	return pages.flatMap((page) => extractDateStart(page.properties.購入日)?.slice(0, 7) ?? []);
}

/** 支出ページから集計に必要なプロパティだけを取り出す形。 */
const EXPENSE_LIST_SHAPE = {
	名前: "title",
	金額: "number",
	カテゴリ: "select",
	購入日: "date",
} as const;

/** 1ヶ月分として読み込む支出の上限。想定外の件数でページが肥大化するのを防ぐ。 */
const MAX_EXPENSES_PER_MONTH = 500;

/** 指定月の支出を金額の大きい順に取得する。月次サマリの明細・集計に使う。 */
export async function queryExpensesInMonth(
	notion: Client,
	dataSourceId: string,
	month: string,
): Promise<{ items: MonthlyExpense[]; truncated: boolean }> {
	const { start, endExclusive } = monthRange(month);

	const pages = await fetchDataSourcePages(
		notion,
		{
			data_source_id: dataSourceId,
			filter: {
				and: [
					{ property: "購入日", date: { on_or_after: start } },
					{ property: "購入日", date: { before: endExclusive } },
				],
			},
			sorts: [{ property: "金額", direction: "descending" }],
		},
		MAX_EXPENSES_PER_MONTH,
	);

	const items: MonthlyExpense[] = [];
	for (const page of pages) {
		if (!hasProperties(page.properties, EXPENSE_LIST_SHAPE)) {
			continue;
		}
		const properties = page.properties;
		items.push({
			name: properties.名前.title
				.map((part) => part.plain_text)
				.join("")
				.trim(),
			amount: properties.金額.number ?? 0,
			category: properties.カテゴリ.select?.name ?? UNCATEGORIZED,
			date: properties.購入日.date?.start.slice(0, 10) ?? null,
			note: noteOf(page.properties) ?? "",
		});
	}

	return { items, truncated: pages.length >= MAX_EXPENSES_PER_MONTH };
}

/**
 * 1回の実行でリレーションを張り直す上限。
 * Notion 側の書き込みは1件1リクエストなので、
 * 想定外の件数を一気に処理して実行時間を食い潰さないよう区切る。
 */
const MAX_RELATION_LINKS_PER_RUN = 20;

/**
 * 指定月の支出のうち「月次サマリ」リレーションが空のものを、その月のサマリページに繋ぐ。
 *
 * Notion で直接入力した支出はリレーションを張り忘れやすく、
 * 張り忘れるとサマリ側の集計プロパティ（総支出など）から丸ごと漏れる。
 * 購入日から所属する月は一意に決まるので、ここで機械的に補完する。
 */
export async function linkExpensesToSummary(
	notion: Client,
	dataSourceId: string,
	month: string,
	summaryPageId: string,
): Promise<{ linked: number; failed: number; truncated: boolean }> {
	const { start, endExclusive } = monthRange(month);

	const pages = await fetchDataSourcePages(
		notion,
		{
			data_source_id: dataSourceId,
			filter: {
				and: [
					{ property: "購入日", date: { on_or_after: start } },
					{ property: "購入日", date: { before: endExclusive } },
					{ property: "月次サマリ", relation: { is_empty: true } },
				],
			},
		},
		MAX_RELATION_LINKS_PER_RUN,
	);

	let linked = 0;
	let failed = 0;

	for (const page of pages) {
		try {
			await notion.pages.update({
				page_id: page.id,
				properties: { 月次サマリ: { relation: [{ id: summaryPageId }] } },
			});
			linked += 1;
		} catch (error) {
			// 1件失敗しても残りは繋ぐ。次回の実行で再度対象になる。
			log("warn", "expense_link_failed", { pageId: page.id, month, ...describeError(error) });
			failed += 1;
		}
	}

	// 上限に達した場合はまだ残っている可能性がある。次回の実行で続きを処理する。
	return { linked, failed, truncated: pages.length >= MAX_RELATION_LINKS_PER_RUN };
}
