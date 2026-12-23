import { Hono } from "hono";
import type { AppEnv } from "../env";
import { describeError, log } from "../lib/log";
import { buildErrorBody, toFieldErrors } from "../lib/response";
import { apiKeyAuth } from "../middleware/auth";
import { fetchMonthlyStatus, MonthlyInputError, saveMonthlyInput } from "../services/monthly-input";
import { createNotionServiceFromEnv, refreshSummaryPage } from "../services/summary-refresh";
import { monthlyInputSchema } from "../validators/monthly";

export const monthlyRoute = new Hono<AppEnv>();

monthlyRoute.use("*", apiKeyAuth);

/** 直近の月の給料・賞与・貯金・投資を返す。入力画面の初期値に使う。 */
monthlyRoute.get("/", async (c) =>
	c.json({ success: true, months: await fetchMonthlyStatus(createNotionServiceFromEnv(c.env)) }),
);

/** 1ヶ月ぶんの給料・賞与・貯金・投資を書き込む。省いた項目には触れない。 */
monthlyRoute.post("/", async (c) => {
	const requestId = c.get("requestId");

	const body = await c.req.json().catch(() => undefined);
	if (body === undefined) {
		return c.json(buildErrorBody("invalid_json", "リクエストボディが JSON として解釈できません。", requestId), 400);
	}

	const input = monthlyInputSchema.safeParse(body);
	if (!input.success) {
		const errors = toFieldErrors(input.error);
		return c.json(
			buildErrorBody("validation_error", errors[0]?.message ?? "リクエストが不正です。", requestId, errors),
			400,
		);
	}

	const notionService = createNotionServiceFromEnv(c.env);
	let summaryPageId: string;
	try {
		summaryPageId = await saveMonthlyInput(notionService, input.data);
	} catch (error) {
		if (error instanceof MonthlyInputError) {
			return c.json(buildErrorBody(error.code, error.message, requestId), 409);
		}
		throw error;
	}

	// 保存はできているので、サマリの作り直しに失敗しても成功として返す。
	const refreshed = await refreshSummaryPage(notionService, summaryPageId).then(
		() => true,
		(error) => {
			log("warn", "monthly_summary_refresh_failed", { requestId, ...describeError(error) });
			return false;
		},
	);

	// 金額はログに残さない。
	log("info", "monthly_input_saved", { requestId, month: input.data.month, refreshed });
	return c.json({ success: true, month: input.data.month, refreshed });
});
