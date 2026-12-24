import { APIResponseError, isNotionClientError, RequestTimeoutError } from "@notionhq/client";
import { Hono } from "hono";
import type { AppEnv, Bindings } from "./env";
import { currentMonthInJst, previousMonth } from "./lib/date";
import { describeError, log } from "./lib/log";
import { InvalidRequestError } from "./lib/request";
import { buildErrorBody } from "./lib/response";
import { apiKeyAuth } from "./middleware/auth";
import { requestContext } from "./middleware/request-context";
import { expensesRoute } from "./routes/expenses";
import { importsRoute } from "./routes/imports";
import { monthlyRoute } from "./routes/monthly";
import { summaryRoute } from "./routes/summary";
import { categorizeLearnedExpenses, runMonthlyUpkeep } from "./services/monthly-upkeep";
import { createNotionServiceFromEnv, refreshMonthSummary, refreshSummaryPage } from "./services/summary-refresh";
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

	if (err instanceof InvalidRequestError) {
		return c.json(buildErrorBody(err.code, err.message, requestId, err.errors), 400);
	}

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

/** 定期実行。wrangler.jsonc の crons と揃える。1回あたりの呼び出し回数に上限があるので、時刻を分けている。 */
async function scheduled(event: ScheduledController, env: Bindings) {
	switch (event.cron) {
		case "0 * * * *":
			return refreshSummary(event, env, currentMonthInJst());
		case "15 * * * *":
			// 月初は前月の資産額をあとから記入することが多いので、前月も見る。
			return refreshSummary(event, env, previousMonth(currentMonthInJst()));
		default:
			return runUpkeep(event, env);
	}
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
 * 定期実行。その月のサマリページを最新化する。
 * 内容が変わっていなければ何も書かないので、頻繁に走っても Notion の更新履歴は汚れない。
 */
async function refreshSummary(event: ScheduledController, env: Bindings, month: string) {
	const startedAt = Date.now();

	try {
		const results = await refreshMonthSummary(createNotionServiceFromEnv(env), month);

		log("info", "summary_cron", {
			cron: event.cron,
			durationMs: Date.now() - startedAt,
			month,
			statuses: results.map((result) => result.status),
		});
	} catch (error) {
		log("error", "summary_cron_failed", { cron: event.cron, month, ...describeError(error) });
	}
}

export default {
	fetch: app.fetch,
	scheduled,
};
