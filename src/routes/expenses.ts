import { Hono } from "hono";
import type { AppEnv } from "../env";
import { todayInJst } from "../lib/date";
import { describeError, log } from "../lib/log";
import { readBody } from "../lib/request";
import { apiKeyAuth } from "../middleware/auth";
import { buildCategoryIndex, decideCategory } from "../services/category";
import { CATEGORY_HISTORY_LIMIT, nameAwaitingExpense } from "../services/mail-import";
import type { createNotionService } from "../services/notion";
import { createNotionServiceFromEnv } from "../services/summary-refresh";
import { expenseSchema } from "../validators/expense";

export const expensesRoute = new Hono<AppEnv>();

expensesRoute.use("*", apiKeyAuth);

expensesRoute.post("/", async (c) => {
	const requestId = c.get("requestId");

	const expense = await readBody(c, expenseSchema);
	// 購入日の入力を省けるよう、未指定なら JST の今日を補完する。
	const date = expense.date ?? todayInJst();

	const notionService = createNotionServiceFromEnv(c.env);

	// カテゴリは自動決定に対応するため、リクエストに含まれないことを許容している。
	// 指定がある場合は履歴を引かずにそのまま使う（無駄な Notion 呼び出しを避ける）。
	const category = expense.category ?? (await autoCategory(notionService, expense.name, requestId));

	const awaitingPageId =
		expense.paymentMethod === "カード"
			? await nameAwaitingExpense(notionService, { name: expense.name, category, amount: expense.amount, date })
			: null;
	const notionPage =
		awaitingPageId === null
			? await notionService.createExpensePage(
					{ ...expense, date, category },
					// 購入日を UTC 0時として渡す。JST 補正を掛けると月初が前月にずれる。
					await notionService.fetchSummaryIdByDate(new Date(`${date}T00:00:00Z`)),
				)
			: { id: awaitingPageId, url: `https://www.notion.so/${awaitingPageId.replaceAll("-", "")}` };

	return c.json({
		success: true,
		pageId: notionPage.id,
		url: notionPage.url,
		category,
		categorySource: expense.category ? "request" : "auto",
		expense: {
			name: expense.name,
			amount: expense.amount,
			paymentMethod: expense.paymentMethod,
			date,
			category,
		},
	});
});

/**
 * 支出名からカテゴリを推定する。
 * 履歴の取得に失敗しても登録自体は通したいので、静的キーワードだけで判定する
 * フォールバックに切り替える。
 */
async function autoCategory(
	notionService: ReturnType<typeof createNotionService>,
	name: string,
	requestId: string,
): Promise<string> {
	try {
		const history = await notionService.fetchExpenseCategoryRecords(CATEGORY_HISTORY_LIMIT);
		return decideCategory(name, buildCategoryIndex(history));
	} catch (error) {
		log("warn", "category_history_unavailable", { requestId, ...describeError(error) });
		return decideCategory(name, buildCategoryIndex([]));
	}
}
