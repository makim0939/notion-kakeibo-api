import { Hono } from "hono";
import type { AppEnv } from "../env";
import { log } from "../lib/log";
import { buildErrorBody, toFieldErrors } from "../lib/response";
import { apiKeyAuth } from "../middleware/auth";
import { parseCardNotification } from "../services/card-notification";
import { CashMemoError, importCashMemo } from "../services/cash-memo";
import { expirePendingExpenses, importPaymentMail, importTap } from "../services/mail-import";
import { PaymentMailFormatError, parsePaymentMail } from "../services/payment-mail";
import { importPayPayCsv, PayPayCsvError } from "../services/paypay-csv";
import { createNotionServiceFromEnv } from "../services/summary-refresh";
import { cardNotificationSchema } from "../validators/card-notification";
import { paymentMailSchema } from "../validators/payment-mail";
import { tapSchema } from "../validators/tap";
import { cashMemoSchema, payPayCsvSchema } from "../validators/text-import";

export const importsRoute = new Hono<AppEnv>();

importsRoute.use("*", apiKeyAuth);

/** タッチ決済を1件受け取り、支払った直後に登録する。 */
importsRoute.post("/tap", async (c) => {
	const requestId = c.get("requestId");

	const body = await c.req.json().catch(() => undefined);
	if (body === undefined) {
		return c.json(buildErrorBody("invalid_json", "リクエストボディが JSON として解釈できません。", requestId), 400);
	}

	const input = tapSchema.safeParse(body);
	if (!input.success) {
		const errors = toFieldErrors(input.error);
		return c.json(
			buildErrorBody("validation_error", errors[0]?.message ?? "リクエストが不正です。", requestId, errors),
			400,
		);
	}

	const status = await importTap(createNotionServiceFromEnv(c.env), input.data);
	log("info", "tap_imported", { requestId, status, hasMerchant: input.data.merchant !== null });
	return c.json({ success: true, status });
});

/** 楽天カードアプリの通知を1件受け取り、利用直後に金額と日付を登録する。店名はあとから届くメールで埋まる。 */
importsRoute.post("/notification", async (c) => {
	const requestId = c.get("requestId");

	const body = await c.req.json().catch(() => undefined);
	if (body === undefined) {
		return c.json(buildErrorBody("invalid_json", "リクエストボディが JSON として解釈できません。", requestId), 400);
	}

	const input = cardNotificationSchema.safeParse(body);
	if (!input.success) {
		const errors = toFieldErrors(input.error);
		return c.json(
			buildErrorBody("validation_error", errors[0]?.message ?? "リクエストが不正です。", requestId, errors),
			400,
		);
	}

	try {
		const notification = parseCardNotification(input.data);
		if (notification === null) {
			return c.json({ success: true, status: "ignored" });
		}

		const { id, charges } = notification;
		const result = await importPaymentMail(createNotionServiceFromEnv(c.env), id, { kind: "notification", charges });
		log("info", "card_notification_imported", { requestId, ...result });
		return c.json({ success: true, status: "imported", ...result });
	} catch (error) {
		if (!(error instanceof PaymentMailFormatError)) {
			throw error;
		}
		log("error", "card_notification_unreadable", { requestId, reason: error.message });
		return c.json(
			buildErrorBody(
				"unreadable_notification",
				"通知を読み取れませんでした。文面が変わった可能性があります。",
				requestId,
			),
			422,
		);
	}
});

/** 決済メールを1通受け取り、明細を家計簿に反映する。同じメールを何度送っても増えない。 */
importsRoute.post("/mail", async (c) => {
	const requestId = c.get("requestId");

	const body = await c.req.json().catch(() => undefined);
	if (body === undefined) {
		return c.json(buildErrorBody("invalid_json", "リクエストボディが JSON として解釈できません。", requestId), 400);
	}

	const input = paymentMailSchema.safeParse(body);
	if (!input.success) {
		const errors = toFieldErrors(input.error);
		return c.json(
			buildErrorBody("validation_error", errors[0]?.message ?? "リクエストが不正です。", requestId, errors),
			400,
		);
	}

	try {
		const mail = parsePaymentMail(input.data);
		if (mail === null) {
			return c.json({ success: true, status: "ignored" });
		}

		const notionService = createNotionServiceFromEnv(c.env);
		const result = await importPaymentMail(notionService, input.data.id, mail);
		const latestDate = mail.charges
			.map((charge) => charge.date)
			.sort()
			.at(-1);
		if (mail.kind === "confirmed" && latestDate) {
			await expirePendingExpenses(notionService, latestDate);
		}
		log("info", "payment_mail_imported", { requestId, mailId: input.data.id, kind: mail.kind, ...result });
		// 202 は、結びつく支出が届くまで同じメールを送り直してほしいという合図。
		return c.json({ success: true, status: "imported", kind: mail.kind, ...result }, result.waiting > 0 ? 202 : 200);
	} catch (error) {
		if (!(error instanceof PaymentMailFormatError)) {
			throw error;
		}
		log("error", "payment_mail_unreadable", { requestId, mailId: input.data.id, reason: error.message });
		return c.json(
			buildErrorBody(
				"unreadable_mail",
				"決済メールを読み取れませんでした。書式が変わった可能性があります。",
				requestId,
			),
			422,
		);
	}
});

/** 名前と金額、または「ラーメン1000円」のようなひとことを受け取り、現金の支出として登録する。message はそのまま画面に出せる。 */
importsRoute.post("/cash", async (c) => {
	const requestId = c.get("requestId");

	const body = await c.req.json().catch(() => undefined);
	if (body === undefined) {
		return c.json(buildErrorBody("invalid_json", "リクエストボディが JSON として解釈できません。", requestId), 400);
	}

	const input = cashMemoSchema.safeParse(body);
	if (!input.success) {
		const errors = toFieldErrors(input.error);
		return c.json(
			buildErrorBody("validation_error", "金額を1円以上で入れてください。何も登録していません。", requestId, errors),
			400,
		);
	}

	try {
		const result = await importCashMemo(createNotionServiceFromEnv(c.env), input.data);
		log("info", "cash_memo_imported", { requestId, created: result.created, skipped: result.skipped });
		return c.json({ success: true, ...result });
	} catch (error) {
		if (!(error instanceof CashMemoError)) {
			throw error;
		}
		return c.json(buildErrorBody("unreadable_memo", `${error.message}何も登録していません。`, requestId), 422);
	}
});

/** PayPay の取引履歴 CSV を受け取り、支払いを登録する。同じ期間を何度送っても増えない。 */
importsRoute.post("/paypay", async (c) => {
	const requestId = c.get("requestId");

	const body = await c.req.json().catch(() => undefined);
	if (body === undefined) {
		return c.json(buildErrorBody("invalid_json", "リクエストボディが JSON として解釈できません。", requestId), 400);
	}

	const input = payPayCsvSchema.safeParse(body);
	if (!input.success) {
		const errors = toFieldErrors(input.error);
		return c.json(
			buildErrorBody(
				"validation_error",
				"PayPayの取引履歴のファイルを受け取れませんでした。何も登録していません。",
				requestId,
				errors,
			),
			400,
		);
	}

	try {
		const result = await importPayPayCsv(createNotionServiceFromEnv(c.env), input.data.csv);
		const { message: _message, ...counts } = result;
		log("info", "paypay_csv_imported", { requestId, ...counts });
		return c.json({ success: true, ...result });
	} catch (error) {
		if (!(error instanceof PayPayCsvError)) {
			throw error;
		}
		log("error", "paypay_csv_unreadable", { requestId, reason: error.message });
		return c.json(
			buildErrorBody("unreadable_csv", "PayPayの取引履歴を読み取れませんでした。何も登録していません。", requestId),
			422,
		);
	}
});
