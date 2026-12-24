import { Hono } from "hono";
import type { AppEnv } from "../env";
import { describeError, log } from "../lib/log";
import { readBody } from "../lib/request";
import { buildErrorBody } from "../lib/response";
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

	const input = await readBody(c, monthlyInputSchema);

	const notionService = createNotionServiceFromEnv(c.env);
	let summaryPageId: string;
	try {
		summaryPageId = await saveMonthlyInput(notionService, input);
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
	log("info", "monthly_input_saved", { requestId, month: input.month, refreshed });
	return c.json({ success: true, month: input.month, refreshed });
});
