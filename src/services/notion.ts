import type { BlockObjectRequest, PageObjectResponse, QueryDataSourceResponse } from "@notionhq/client";
import { APIErrorCode, Client, isNotionClientError } from "@notionhq/client";
import { monthRange } from "../lib/date";
import { describeError, log } from "../lib/log";
import type {
	CategoryHistoryRecord,
	ExpensePatch,
	ExpenseRequest,
	MonthlyExpense,
	RecordedExpense,
} from "../types/expense";
import { AWAITING_MERCHANT, UNCATEGORIZED } from "../types/expense";
import type { SummaryValues } from "../types/summary";
import { ACHIEVED_MARK, SUMMARY_PROPERTY } from "../types/summary";
import type { RecordedIncome, SummaryAssets } from "./monthly-input";
import type { SummaryPageLink, UnlinkedIncome } from "./monthly-upkeep";
import type { ExistingBlock } from "./summary-page";
import {
	blockBodyOf,
	blockTypeOf,
	MANAGED_MARKER_PREFIX,
	normalizeNotionText,
	selfSignatureOfExisting,
	selfSignatureOfRequest,
	signatureOfExisting,
	summarySignature,
} from "./summary-page";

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

/** Notion API の1リクエストあたりの最大件数。 */
const NOTION_PAGE_SIZE = 100;

/** 1クエリで走査するページ数の上限。無限ループと過大なレイテンシを防ぐ。 */
const MAX_PAGES_PER_QUERY = 20;

/** ブロックの挿入位置。SDK の ContentPositionSchema は公開されていないので、必要な形だけ持つ。 */
type ContentPosition = { type: "start" } | { type: "end" } | { type: "after_block"; after_block: { id: string } };

type PageProperty = PageObjectResponse["properties"][string];

type QueryDataSourceResult = QueryDataSourceResponse["results"][number];

type NotionServiceConfig = {
	apiKey: string;
	databaseId: string;
	dataSourceId: string;
	summaryDataSourceId: string;
	incomeDataSourceId: string;
};

type NotionCreatePageResponse = {
	id: string;
	url: string | null;
};

type PropertyShapeMap = {
	title: "title";
	select: "select";
	rich_text: "rich_text";
	number: "number";
	checkbox: "checkbox";
	date: "date";
};

type PropertyOf<T extends Record<string, keyof PropertyShapeMap>> = {
	[K in keyof T]: Extract<PageProperty, { type: PropertyShapeMap[T[K]] }>;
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

/** 自動取り込みの照合キーを書く列。本人のメモと混ざらないよう「備考」とは分けている。 */
const NOTE_PROPERTY = "照合キー";
/** 列名を変えるまでの間、照合キーを書いている列。 */
const LEGACY_NOTE_PROPERTY = "備考";

/** 照合キーの列名が変わる前でも後でも書けるようにする。存在しない列名は、何も書かれずにエラーになる。 */
async function withNoteProperty<T>(write: (property: string) => Promise<T>): Promise<T> {
	try {
		return await write(NOTE_PROPERTY);
	} catch (error) {
		if (!isNotionClientError(error) || error.code !== APIErrorCode.ValidationError) {
			throw error;
		}
		return write(LEGACY_NOTE_PROPERTY);
	}
}

function noteOf(properties: PageObjectResponse["properties"]): string | null {
	const note = properties[NOTE_PROPERTY] ?? properties[LEGACY_NOTE_PROPERTY];
	return note?.type === "rich_text" ? note.rich_text.map((part) => part.plain_text).join("") : null;
}

const richTextOf = (content: string) => ({ rich_text: content ? [{ text: { content } }] : [] });

export async function createExpensePage(
	notion: Client,
	databaseId: string,
	expense: ExpenseRequest,
	summaryPageId: string | null,
): Promise<NotionCreatePageResponse> {
	const create = (noteProperty: string) =>
		notion.pages.create({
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
				...(expense.note ? { [noteProperty]: richTextOf(expense.note) } : {}),
				...(summaryPageId ? { 月次サマリ: { relation: [{ id: summaryPageId }] } } : {}),
			},
		});
	const response = await (expense.note ? withNoteProperty(create) : create(NOTE_PROPERTY));

	return { id: response.id, url: "url" in response ? response.url : null };
}

/** 登録済みの支出を書き換える。指定しなかった項目には触れない。 */
export async function updateExpensePage(notion: Client, pageId: string, patch: ExpensePatch): Promise<void> {
	const { note } = patch;
	const update = (noteProperty: string) =>
		notion.pages.update({
			page_id: pageId,
			properties: {
				...(patch.name === undefined ? {} : { 名前: { title: [{ text: { content: patch.name } }] } }),
				...(patch.amount === undefined ? {} : { 金額: { number: patch.amount } }),
				...(patch.category === undefined ? {} : { カテゴリ: { select: { name: patch.category } } }),
				...(note === undefined ? {} : { [noteProperty]: richTextOf(note) }),
			},
		});
	await (note === undefined ? update(NOTE_PROPERTY) : withNoteProperty(update));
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

		if (!page.properties.名前.title.length || !page.properties.カテゴリ.select) return [];

		return [
			{
				名前: page.properties.名前.title[0]?.plain_text,
				カテゴリ: page.properties.カテゴリ.select.name,
				照合キー: noteOf(page.properties) ?? "",
			},
		];
	});
}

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
 * ページングしながら取得する。
 * `limit` を渡すとその件数に達した時点で、渡さない場合もページ数の上限で打ち切る。
 */
async function fetchDataSourcePages(
	notion: Client,
	params: Omit<Parameters<Client["dataSources"]["query"]>[0], "start_cursor">,
	limit?: number,
): Promise<PageObjectResponse[]> {
	const pages: PageObjectResponse[] = [];
	let startCursor: string | undefined;

	for (let page = 0; page < MAX_PAGES_PER_QUERY; page++) {
		const remaining = limit === undefined ? NOTION_PAGE_SIZE : limit - pages.length;
		const response = await notion.dataSources.query({
			...params,
			page_size: Math.min(params.page_size ?? NOTION_PAGE_SIZE, remaining),
			start_cursor: startCursor,
		});

		pages.push(...response.results.filter(isFullPage));

		if (!response.has_more || !response.next_cursor) {
			break;
		}
		if (limit !== undefined && pages.length >= limit) {
			break;
		}

		startCursor = response.next_cursor;
	}

	return limit === undefined ? pages : pages.slice(0, limit);
}

function extractTitle(property: unknown): string | undefined {
	if (!isRecord(property) || property.type !== "title" || !Array.isArray(property.title)) {
		return undefined;
	}
	const text = property.title
		.map((part) => (isRecord(part) && typeof part.plain_text === "string" ? part.plain_text : ""))
		.join("")
		.trim();
	return text || undefined;
}

function extractDateStart(property: unknown): string | null {
	if (!isRecord(property) || property.type !== "date" || !isRecord(property.date)) {
		return null;
	}
	return typeof property.date.start === "string" ? property.date.start.slice(0, 10) : null;
}

function isFullPage(page: QueryDataSourceResult): page is PageObjectResponse {
	return "properties" in page;
}

function hasProperties<T extends Record<string, keyof PropertyShapeMap>>(
	properties: PageObjectResponse["properties"],
	shape: T,
): properties is PropertyOf<T> {
	return Object.entries(shape).every(([key, type]) => {
		return properties[key]?.type === type;
	});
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

export type SummarySectionStatus = "created" | "updated" | "unchanged";

/**
 * 自動生成セクションを最新の内容に差し替える。
 * 目印のコールアウトがあればその子ブロックだけを作り直し、無ければページ末尾に新規作成する。
 * ユーザが書いた既存ブロックには一切触れない。
 *
 * 生成結果が現在の内容と同じなら何も書かない。定期実行しても
 * Notion の更新履歴が汚れず、「最終更新」が実際に中身が変わった時刻を指す。
 */
export async function replaceSummarySection(
	notion: Client,
	pageId: string,
	blocks: BlockObjectRequest[],
): Promise<{ status: SummarySectionStatus }> {
	const children = await listPageBlocks(notion, pageId);
	const region = findManagedRegion(children);

	if (!region) {
		// ページ先頭に置く。リンクドDBビューより上に来るので、開いてすぐ数字が目に入る。
		await appendInChunks(notion, pageId, blocks, { type: "start" });
		return { status: "created" };
	}

	const existing = children.slice(region.start, region.end + 1);

	// 先頭の目印は最終更新時刻なので毎回変わる。比較からは外す。
	if (signatureOfExisting(existing.slice(1)) === summarySignature(blocks.slice(1))) {
		return { status: "unchanged" };
	}

	await rewriteRegion(notion, pageId, children, region, existing, blocks);

	return { status: "updated" };
}

/**
 * 管理範囲を作り直す。
 *
 * 表だけは作り直さずに中身を書き換える。表の列幅は Notion API から
 * 読むことも書くこともできず、作り直すと手で調整した幅が失われるため。
 */
async function rewriteRegion(
	notion: Client,
	pageId: string,
	children: ExistingBlock[],
	region: { start: number; end: number },
	existing: ExistingBlock[],
	blocks: BlockObjectRequest[],
): Promise<void> {
	const currentTable = existing.find((block) => block.type === "table");
	const nextIndex = blocks.findIndex((block) => "table" in block);
	const nextTable = nextIndex === -1 ? undefined : blocks[nextIndex];

	// 表が片側にしか無い、または列数が変わった場合は作り直すしかない。
	if ((currentTable || nextTable) && (!currentTable || !nextTable || !sameTableWidth(currentTable, nextTable))) {
		for (const block of existing) {
			await notion.blocks.delete({ block_id: block.id });
		}
		await appendInChunks(notion, pageId, blocks, positionOf(children, region.start));
		return;
	}

	// 両側とも表が無い月（支出がまだ1件も無い）。守るものが無いので範囲全体を突き合わせる。
	if (!currentTable || !nextTable) {
		await syncBlocks(notion, pageId, existing, blocks, positionOf(children, region.start));
		return;
	}

	const currentIndex = existing.indexOf(currentTable);

	await syncBlocks(
		notion,
		pageId,
		existing.slice(0, currentIndex),
		blocks.slice(0, nextIndex),
		positionOf(children, region.start),
	);
	await updateTableRows(notion, currentTable, nextTable);
	await syncBlocks(notion, pageId, existing.slice(currentIndex + 1), blocks.slice(nextIndex + 1), {
		type: "after_block",
		after_block: { id: currentTable.id },
	});
}

/**
 * 既存ブロックを次の内容に合わせる。
 *
 * 並びと種類が一致していれば、中身が変わったブロックだけ書き換える。
 * 毎時の定期実行で実際に変わるのは数ブロックなので、消して作り直すのに比べて
 * Notion への書き込み回数が桁で減る。Workers の無料プランは1実行あたり
 * サブリクエスト50回までで、ここが上限に当たっていた。
 *
 * 並びが変わった場合だけ、従来どおり消して作り直す。
 */
async function syncBlocks(
	notion: Client,
	parentId: string,
	current: ExistingBlock[],
	next: BlockObjectRequest[],
	position: ContentPosition,
): Promise<void> {
	if (!alignedByType(current, next)) {
		for (const block of current) {
			await notion.blocks.delete({ block_id: block.id });
		}
		await appendInChunks(notion, parentId, next, position);
		return;
	}

	for (const [index, block] of current.entries()) {
		await syncBlock(notion, block, next[index]);
	}
}

/** 並びと種類が1対1で対応しているか。一致していれば中身の差し替えだけで済む。 */
function alignedByType(current: ExistingBlock[], next: BlockObjectRequest[]): boolean {
	return current.length === next.length && current.every((block, index) => block.type === blockTypeOf(next[index]));
}

/**
 * ブロック1つを次の内容に合わせる。自分の中身と子を、それぞれ変わっていれば書き換える。
 * blocks.update は子を受け付けないので、子は syncBlocks で別に合わせる。
 */
async function syncBlock(notion: Client, current: ExistingBlock, next: BlockObjectRequest): Promise<void> {
	const { children, ...body } = blockBodyOf(next);

	if (selfSignatureOfExisting(current) !== selfSignatureOfRequest(next)) {
		await notion.blocks.update({
			block_id: current.id,
			[blockTypeOf(next)]: body,
		} as Parameters<typeof notion.blocks.update>[0]);
	}

	if (children) {
		await syncBlocks(notion, current.id, current.children ?? [], children, { type: "end" });
	}
}

function sameTableWidth(current: ExistingBlock, next: BlockObjectRequest): boolean {
	const currentWidth = (current.table as { table_width?: number } | undefined)?.table_width;
	const nextWidth = ("table" in next ? (next.table as { table_width?: number }) : undefined)?.table_width;
	return currentWidth !== undefined && currentWidth === nextWidth;
}

/** 表の行を上から順に書き換える。中身が同じ行は触らない。過不足は行の追加・削除で合わせる。 */
async function updateTableRows(notion: Client, current: ExistingBlock, next: BlockObjectRequest): Promise<void> {
	const currentRows = current.children ?? [];
	const nextRows = (next as { table: { children: BlockObjectRequest[] } }).table.children;
	const shared = Math.min(currentRows.length, nextRows.length);

	for (let index = 0; index < shared; index += 1) {
		if (selfSignatureOfExisting(currentRows[index]) === selfSignatureOfRequest(nextRows[index])) {
			continue;
		}

		const row = nextRows[index] as { table_row: unknown };
		await notion.blocks.update({
			block_id: currentRows[index].id,
			table_row: row.table_row,
		} as Parameters<typeof notion.blocks.update>[0]);
	}

	if (nextRows.length > shared) {
		await notion.blocks.children.append({
			block_id: current.id,
			children: nextRows.slice(shared),
		});
	}

	for (const row of currentRows.slice(nextRows.length)) {
		await notion.blocks.delete({ block_id: row.id });
	}
}

/**
 * 自動生成セクションの範囲を探す。
 *
 * ページ先頭の「🔄 最終更新 …」から始まり、テンプレート由来のブロックの手前で終わる。
 * 終端の目印を別に置くとページに余計な行が増えるので、こちらが生成しない
 * 種類のブロック（見出し3・リンクドDBビュー）が現れた時点を境界とみなす。
 * 区切り線はどちらの持ち物か判別できないため、末尾のものは範囲に含めない。
 */
function findManagedRegion(blocks: ExistingBlock[]): { start: number; end: number } | undefined {
	const start = blocks.findIndex(
		(block) => block.type === "paragraph" && plainTextOf(block).startsWith(MANAGED_MARKER_PREFIX),
	);
	if (start === -1) {
		return undefined;
	}

	let end = start;
	for (let index = start + 1; index < blocks.length; index += 1) {
		if (blocks[index].type === "heading_3" || blocks[index].type === "child_database") {
			break;
		}
		end = index;
	}

	while (end > start && blocks[end].type === "divider") {
		end -= 1;
	}

	return { start, end };
}

/** 削除した位置にそのまま書き戻すための挿入位置。 */
function positionOf(blocks: ExistingBlock[], start: number): ContentPosition {
	const previous = blocks[start - 1];
	return previous ? { type: "after_block", after_block: { id: previous.id } } : { type: "start" };
}

function plainTextOf(block: ExistingBlock): string {
	const body = block[block.type] as { rich_text?: { plain_text: string }[] } | undefined;
	return normalizeNotionText(body?.rich_text?.map((part) => part.plain_text).join("") ?? "");
}

/**
 * ページのブロックを読む。
 * 表の行は1段、段組みは「列 → 中身」で2段ぶら下がるので、そこまで潜って読む
 * （中まで見ないと「数値が変わったのに変化なし」と誤判定する）。
 *
 * syncBlocks はここで読んだ子を「既存の子の全部」とみなすので、
 * 生成するブロックをこれより深くする場合はこの深さも一緒に増やすこと。
 * 深さが足りないと、既存の子を消さずに追加してしまい中身が二重になる。
 */
const MANAGED_BLOCK_DEPTH = 2;

function listPageBlocks(notion: Client, pageId: string): Promise<ExistingBlock[]> {
	return listChildren(notion, pageId, MANAGED_BLOCK_DEPTH);
}

/**
 * 指定ブロックの子を全部読む。
 * 表は行が子ブロックになるので、1段だけ潜って中身も取る
 * （中身まで見ないと「表の数値が変わったのに変化なし」と誤判定するため）。
 */
async function listChildren(notion: Client, blockId: string, remainingDepth: number): Promise<ExistingBlock[]> {
	const blocks: ExistingBlock[] = [];
	let cursor: string | undefined;

	do {
		const response = await notion.blocks.children.list({
			block_id: blockId,
			start_cursor: cursor,
			page_size: NOTION_PAGE_SIZE,
		});
		for (const block of response.results) {
			if (!("type" in block)) {
				continue;
			}
			const entry = block as unknown as ExistingBlock;
			// リンクドDBビューは子を辿れないので触らない。
			if (block.has_children && remainingDepth > 0 && block.type !== "child_database") {
				entry.children = await listChildren(notion, block.id, remainingDepth - 1);
			}
			blocks.push(entry);
		}
		cursor = response.has_more ? (response.next_cursor ?? undefined) : undefined;
	} while (cursor);

	return blocks;
}

/** append は1リクエスト100ブロックまでなので分割して送る。 */
async function appendInChunks(
	notion: Client,
	blockId: string,
	blocks: BlockObjectRequest[],
	position: ContentPosition,
): Promise<void> {
	let at = position;

	for (let index = 0; index < blocks.length; index += NOTION_PAGE_SIZE) {
		const response = await notion.blocks.children.append({
			block_id: blockId,
			children: blocks.slice(index, index + NOTION_PAGE_SIZE),
			position: at,
		});

		// 2回目以降は、直前に入れた最後のブロックの後ろに続ける。
		const last = response.results.at(-1);
		if (last) {
			at = { type: "after_block", after_block: { id: last.id } };
		}
	}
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

function readNumber(property: unknown): number | null {
	if (!isRecord(property)) {
		return null;
	}

	switch (property.type) {
		case "number":
			return typeof property.number === "number" ? property.number : null;
		case "formula":
			return isRecord(property.formula) && typeof property.formula.number === "number" ? property.formula.number : null;
		case "rollup":
			return readRollupNumber(property.rollup);
		default:
			return null;
	}
}

/**
 * ロールアップは function によって形が変わる。
 * sum なら number、show_original なら配列（中身は number か formula）で返ってくる。
 */
function readRollupNumber(rollup: unknown): number | null {
	if (!isRecord(rollup)) {
		return null;
	}

	if (typeof rollup.number === "number") {
		return rollup.number;
	}

	if (Array.isArray(rollup.array)) {
		for (const item of rollup.array) {
			const value = readNumber(item);
			if (value !== null) {
				return value;
			}
		}
	}

	return null;
}

function readAchieved(property: unknown): boolean {
	if (!isRecord(property) || property.type !== "formula" || !isRecord(property.formula)) {
		return false;
	}
	return property.formula.string === ACHIEVED_MARK;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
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
const INCOME_SUMMARY_PROPERTY = "家計簿";

async function setRelation(notion: Client, pageId: string, property: string, targetPageId: string): Promise<void> {
	await notion.pages.update({ page_id: pageId, properties: { [property]: { relation: [{ id: targetPageId }] } } });
}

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

async function updateSummaryAssets(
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

async function createIncome(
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
const MAX_RELATION_LINKS_PER_RUN = 50;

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

export type ExpenseViewStatus = "updated" | "unchanged" | "not_found";

/**
 * サマリページに置かれた支出DBのリンクドビューに、その月のフィルタをかける。
 *
 * グルーピング・ソート・列の計算（合計）はテンプレート側で設定済みで、
 * とくに「計算」は API から設定できない。そのため送るのは filter だけにして、
 * テンプレートで作り込んだ表示設定をそのまま活かす。
 * Notion のテンプレート機能では「その月だけ」の条件を作れないので、ここが穴埋めになる。
 */
export async function updateExpenseViewForMonth(
	notion: Client,
	dataSourceId: string,
	summaryPageId: string,
	month: string,
): Promise<ExpenseViewStatus> {
	const wrapperIds = await findLinkedDatabaseIds(notion, summaryPageId);
	if (wrapperIds.length === 0) {
		return "not_found";
	}

	// 表と円グラフのように同じページに複数置かれることがあるので、まとめて絞る。
	const views = await findViewsInDatabases(notion, dataSourceId, wrapperIds);
	if (views.length === 0) {
		return "not_found";
	}

	const { start, endExclusive } = monthRange(month);
	const stale = views.filter((view) => !viewCoversMonth(view.filter, start, endExclusive));
	if (stale.length === 0) {
		return "unchanged";
	}

	for (const view of stale) {
		await notion.views.update({
			view_id: view.id,
			// SDK の ViewFilterRequest は空オブジェクト型で、実際に受け付ける
			// データソースクエリと同じ形を表現できていないため、ここだけ型を通す。
			filter: {
				and: [
					{ property: "購入日", date: { on_or_after: start } },
					{ property: "購入日", date: { before: endExclusive } },
				],
			} as unknown as Record<string, never>,
		});
	}

	return "updated";
}

/**
 * ページ直下のリンクドDBブロックの id を集める。
 * リンクドビューは child_database ブロックとして現れ、その id がそのまま
 * views.list の database_id になる（支出DB本体の id とは別物）。
 */
async function findLinkedDatabaseIds(notion: Client, pageId: string): Promise<string[]> {
	const ids: string[] = [];
	let cursor: string | undefined;

	do {
		const response = await notion.blocks.children.list({
			block_id: pageId,
			start_cursor: cursor,
			page_size: NOTION_PAGE_SIZE,
		});
		for (const block of response.results) {
			if ("type" in block && block.type === "child_database") {
				ids.push(block.id);
			}
		}
		cursor = response.has_more ? (response.next_cursor ?? undefined) : undefined;
	} while (cursor);

	return ids;
}

/**
 * 指定したリンクドDBブロックが持つ、支出データソースのビューを集める。
 *
 * data_source_id で引くと、そのデータソースを表示しているビューが
 * ワークスペース中から全部返る（サマリページが増えるほど増える）。
 * database_id で引けばそのブロックのビューだけで済むので、
 * 一覧に対して1件ずつ親を照合する必要がなくなる。
 *
 * 一覧は id しか返さないため、フィルタを見るには結局1件ずつ引く。
 * ただし対象はそのページに置かれた表と円グラフだけなので数は増えない。
 */
async function findViewsInDatabases(
	notion: Client,
	dataSourceId: string,
	databaseIds: string[],
): Promise<{ id: string; filter: unknown }[]> {
	const found: { id: string; filter: unknown }[] = [];

	for (const databaseId of databaseIds) {
		let cursor: string | undefined;

		do {
			const response = await notion.views.list({
				database_id: databaseId,
				start_cursor: cursor,
				page_size: NOTION_PAGE_SIZE,
			});

			for (const reference of response.results) {
				const view = await notion.views.retrieve({ view_id: reference.id });

				// 支出以外のDBをページに貼った場合に、購入日のフィルタを当ててしまわないよう確かめる。
				// retrieve の結果に含まれるので、これ自体は追加のリクエストにならない。
				if (!showsDataSource(view, dataSourceId)) {
					continue;
				}

				found.push({ id: view.id, filter: "filter" in view ? view.filter : null });
			}

			cursor = response.has_more ? (response.next_cursor ?? undefined) : undefined;
		} while (cursor);
	}

	return found;
}

/**
 * ビューが指定のデータソースを表示しているか。
 * data_source_id が返らない場合は判定材料が無いので、対象とみなして先に進む
 * （ここで弾くと、月のフィルタが当たらないまま静かに放置されるため）。
 */
function showsDataSource(view: object, dataSourceId: string): boolean {
	const id = "data_source_id" in view ? (view as { data_source_id?: unknown }).data_source_id : undefined;

	if (typeof id !== "string") {
		return true;
	}
	return id.replaceAll("-", "") === dataSourceId.replaceAll("-", "");
}

/**
 * 既存フィルタが目的の月をそのまま表しているかを判定する。
 * Notion はフィルタをプロパティ名ではなく id で返すため、
 * プロパティを見ずに日付の境界だけで比べる。
 */
function viewCoversMonth(filter: unknown, start: string, endExclusive: string): boolean {
	const bounds = new Set<string>();

	const walk = (node: unknown) => {
		if (Array.isArray(node)) {
			for (const child of node) {
				walk(child);
			}
			return;
		}
		if (typeof node !== "object" || node === null) {
			return;
		}
		for (const value of Object.values(node)) {
			if (typeof value === "string") {
				bounds.add(value);
			} else {
				walk(value);
			}
		}
	};
	walk(filter);

	return bounds.has(start) && bounds.has(endExclusive);
}
