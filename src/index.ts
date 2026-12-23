import { APIResponseError, isNotionClientError, RequestTimeoutError } from "@notionhq/client";
import { Hono } from "hono";
import type { AppEnv, Bindings } from "./env";
import { currentMonthInJst, previousMonth } from "./lib/date";
import { describeError, log } from "./lib/log";
import { buildErrorBody } from "./lib/response";
import { apiKeyAuth } from "./middleware/auth";
import { requestContext } from "./middleware/request-context";
import { expensesRoute } from "./routes/expenses";
import { importsRoute } from "./routes/imports";
import { monthlyRoute } from "./routes/monthly";
import { summaryRoute } from "./routes/summary";
import { categorizeLearnedExpenses, runMonthlyUpkeep } from "./services/monthly-upkeep";
import { createNotionServiceFromEnv, refreshRecentSummaries, refreshSummaryPage } from "./services/summary-refresh";
import { EXPENSE_CATEGORIES, PAYMENT_METHODS, UNCATEGORIZED } from "./types/expense";

const app = new Hono<AppEnv>();

app.use("*", requestContext);

// 疎通確認用。監視から叩けるよう認証は不要にしている。
app.get("/", (c) => c.text("OK"));
app.get("/health", (c) => c.json({ status: "ok" }));

// ショートカット側で選択肢を組み立てられるように、受け付ける値を返す。
app.get("/categories", apiKeyAuth, (c) =>
	c.json({
		success: true,
		categories: EXPENSE_CATEGORIES,
		uncategorized: UNCATEGORIZED,
		paymentMethods: PAYMENT_METHODS,
	}),
);

app.route("/expenses", expensesRoute);
app.route("/summary", summaryRoute);
app.route("/imports", importsRoute);
app.route("/monthly", monthlyRoute);

app.notFound((c) => c.json(buildErrorBody("not_found", "エンドポイントが存在しません。", c.get("requestId")), 404));

app.onError((err, c) => {
	const requestId = c.get("requestId");

	if (isNotionClientError(err)) {
		// Notion のメッセージには内部情報が載りうるのでログにだけ残す。
		log("error", "notion_api_error", { requestId, notionCode: err.code, ...describeError(err) });

		const rateLimited = err instanceof APIResponseError && err.status === 429;
		const timedOut = err instanceof RequestTimeoutError;

		return c.json(
			{
				...buildErrorBody(
					"notion_error",
					rateLimited
						? "Notionが混み合っています。少し待ってから、もう一度お試しください。"
						: timedOut
							? "Notionから返事がありませんでした。登録できたかをNotionで確認してから、もう一度お試しください。"
							: "Notionでの処理に失敗しました。続くときは、Notionの列名や接続の設定を確認してください。",
					requestId,
				),
				// 原因の切り分け用。Notion のエラーコードで、機密情報は含まない。
				notionCode: err.code,
			},
			rateLimited || timedOut ? 503 : 502,
		);
	}

	log("error", "unhandled_error", { requestId, ...describeError(err) });

	return c.json(buildErrorBody("internal_error", "エラーが起きました。もう一度お試しください。", requestId), 500);
});

/** wrangler.jsonc の crons と揃える。 */
const UPKEEP_CRON = "30 * * * *";

async function scheduled(event: ScheduledController, env: Bindings) {
	await (event.cron === UPKEEP_CRON ? runUpkeep(event, env) : refreshSummaries(event, env));
}

/** 定期実行。リレーションと未分類のカテゴリを補完し、あとから支出が変わった過去の月のサマリを作り直す。 */
async function runUpkeep(event: ScheduledController, env: Bindings) {
	try {
		const notionService = createNotionServiceFromEnv(env);
		const result = await runMonthlyUpkeep(notionService);
		let categorized = 0;
		if (result.stalePageId !== null) {
			await refreshSummaryPage(notionService, result.stalePageId);
		} else {
			// サマリの作り直しと重なると呼び出し回数の上限に近づくので、ない回にだけ行う。
			categorized = await categorizeLearnedExpenses(notionService);
		}
		log("info", "upkeep_cron", { cron: event.cron, ...result, categorized });
		await notionService.focusViewOnMonth(env.NOTION_LAST_MONTH_VIEW_ID, previousMonth(currentMonthInJst()));
	} catch (error) {
		log("error", "upkeep_cron_failed", { cron: event.cron, ...describeError(error) });
	}
}

/**
 * 定期実行。今月と前月のサマリページを最新化する。
 * 内容が変わっていなければ何も書かないので、頻繁に走っても
 * Notion の更新履歴は汚れない。手動更新（GET /summary）を待たずに
 * 「後から資産額を記入した」ケースを拾える。
 */
async function refreshSummaries(event: ScheduledController, env: Bindings) {
	const startedAt = Date.now();

	try {
		const results = await refreshRecentSummaries(createNotionServiceFromEnv(env));

		log("info", "summary_cron", {
			cron: event.cron,
			durationMs: Date.now() - startedAt,
			total: results.length,
			changed: results.filter((result) => result.status !== "unchanged").length,
			pages: results.map((result) => ({ month: result.month, status: result.status })),
		});
	} catch (error) {
		log("error", "summary_cron_failed", { cron: event.cron, ...describeError(error) });
	}
}

export default {
	fetch: app.fetch,
	scheduled,
};
