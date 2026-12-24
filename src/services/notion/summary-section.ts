import type { BlockObjectRequest, Client } from "@notionhq/client";
import {
	blockBodyOf,
	blockTypeOf,
	type ExistingBlock,
	MANAGED_MARKER_PREFIX,
	normalizeNotionText,
	selfSignatureOfExisting,
	selfSignatureOfRequest,
	signatureOfExisting,
	summarySignature,
} from "../summary-page";
import { NOTION_PAGE_SIZE } from "./query";

/** ブロックの挿入位置。SDK の ContentPositionSchema は公開されていないので、必要な形だけ持つ。 */
type ContentPosition = { type: "start" } | { type: "end" } | { type: "after_block"; after_block: { id: string } };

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
