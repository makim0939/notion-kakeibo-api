import type { Client } from "@notionhq/client";
import { monthRange } from "../../lib/date";
import { NOTION_PAGE_SIZE } from "./query";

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
		await setViewMonth(notion, view.id, start, endExclusive);
	}

	return "updated";
}

/** 決まったビュー1つを、指定月の支出だけに絞る。Notion の相対日付には「先月」がないため、月が変わるたびに書き換える。 */
export async function focusViewOnMonth(notion: Client, viewId: string, month: string): Promise<ExpenseViewStatus> {
	const { start, endExclusive } = monthRange(month);
	const view = await notion.views.retrieve({ view_id: viewId });
	if (viewCoversMonth("filter" in view ? view.filter : null, start, endExclusive)) {
		return "unchanged";
	}
	await setViewMonth(notion, viewId, start, endExclusive);
	return "updated";
}

async function setViewMonth(notion: Client, viewId: string, start: string, endExclusive: string): Promise<void> {
	await notion.views.update({
		view_id: viewId,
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
