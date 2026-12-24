import type { Client, PageObjectResponse, QueryDataSourceResponse } from "@notionhq/client";

/** Notion API の1リクエストあたりの最大件数。 */
export const NOTION_PAGE_SIZE = 100;

/** 1クエリで走査するページ数の上限。無限ループと過大なレイテンシを防ぐ。 */
export const MAX_PAGES_PER_QUERY = 20;

type PageProperty = PageObjectResponse["properties"][string];

type QueryDataSourceResult = QueryDataSourceResponse["results"][number];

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

/**
 * ページングしながら取得する。
 * `limit` を渡すとその件数に達した時点で、渡さない場合もページ数の上限で打ち切る。
 */
export async function fetchDataSourcePages(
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

export function extractTitle(property: unknown): string | undefined {
	if (!isRecord(property) || property.type !== "title" || !Array.isArray(property.title)) {
		return undefined;
	}
	const text = property.title
		.map((part) => (isRecord(part) && typeof part.plain_text === "string" ? part.plain_text : ""))
		.join("")
		.trim();
	return text || undefined;
}

export function extractDateStart(property: unknown): string | null {
	if (!isRecord(property) || property.type !== "date" || !isRecord(property.date)) {
		return null;
	}
	return typeof property.date.start === "string" ? property.date.start.slice(0, 10) : null;
}

function isFullPage(page: QueryDataSourceResult): page is PageObjectResponse {
	return "properties" in page;
}

export function hasProperties<T extends Record<string, keyof PropertyShapeMap>>(
	properties: PageObjectResponse["properties"],
	shape: T,
): properties is PropertyOf<T> {
	return Object.entries(shape).every(([key, type]) => {
		return properties[key]?.type === type;
	});
}

export function readNumber(property: unknown): number | null {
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

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export async function setRelation(
	notion: Client,
	pageId: string,
	property: string,
	targetPageId: string,
): Promise<void> {
	await notion.pages.update({ page_id: pageId, properties: { [property]: { relation: [{ id: targetPageId }] } } });
}
