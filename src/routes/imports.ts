import { Hono } from "hono";
import type { AppEnv } from "../env";
import { describeError, log } from "../lib/log";
import { readBody } from "../lib/request";
import { buildErrorBody } from "../lib/response";
import { apiKeyAuth } from "../middleware/auth";
import { parseCardNotification } from "../services/card-notification";
import { CashMemoError, importCashMemo } from "../services/cash-memo";
import { importInvestmentMail, parseInvestmentMail } from "../services/investment-mail";
import { expirePendingExpenses, importPaymentMail } from "../services/mail-import";
import { importOrderMail, parseOrderMail } from "../services/order-mail";
import { PaymentMailFormatError, parsePaymentMail } from "../services/payment-mail";
import { importPayPayCsv, PayPayCsvError } from "../services/paypay-csv";
import { importPayPayNotice, parsePayPayNotice } from "../services/paypay-notification";
import { createNotionServiceFromEnv, refreshSummaryPage } from "../services/summary-refresh";
import { cardNotificationSchema } from "../validators/card-notification";
import { paymentMailSchema } from "../validators/payment-mail";
import { cashMemoSchema, payPayCsvSchema } from "../validators/text-import";

export const importsRoute = new Hono<AppEnv>();

importsRoute.use("*", apiKeyAuth);

/**
 * 楽天カードか PayPay のアプリの通知を1件受け取り、利用直後に登録する。
 * どちらのアプリかは文面で見分ける。カードの店名はあとから届くメールで埋まる。
 */
importsRoute.post("/notification", async (c) => {
	const requestId = c.get("requestId");

	const input = await readBody(c, cardNotificationSchema);

	try {
		const notification = parseCardNotification(input);
		if (notification === null) {
			const notice = parsePayPayNotice(input);
			if (notice === null) {
				return c.json({ success: true, status: "ignored" });
			}
			const result = await importPayPayNotice(createNotionServiceFromEnv(c.env), notice, input);
			log(result.status === "unreadable" ? "error" : "info", "paypay_notification_received", { requestId, ...result });
			return c.json({ success: true, ...result });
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

	const input = await readBody(c, paymentMailSchema);

	try {
		const mail = parsePaymentMail(input);
		const notionService = createNotionServiceFromEnv(c.env);
		if (mail === null) {
			const receivedAt = input.receivedAt ? new Date(input.receivedAt) : new Date();
			const investment = parseInvestmentMail(input, receivedAt);
			if (investment !== null) {
				const { status, summaryPageId } = await importInvestmentMail(notionService, investment);
				if (status === "imported" && summaryPageId) {
					// 入力はできているので、作り直しに失敗しても1時間ごとの更新に任せる。
					await refreshSummaryPage(notionService, summaryPageId).catch((error) =>
						log("warn", "monthly_summary_refresh_failed", { requestId, ...describeError(error) }),
					);
				}
				log("info", "investment_mail_imported", { requestId, mailId: input.id, status });
				return c.json({ success: true, status }, status === "waiting" ? 202 : 200);
			}
			const order = parseOrderMail(input);
			if (order === null) {
				return c.json({ success: true, status: "ignored" });
			}
			const { status } = await importOrderMail(notionService, input.id, order, receivedAt);
			log("info", "order_mail_imported", { requestId, mailId: input.id, status });
			return c.json({ success: true, status }, status === "waiting" ? 202 : 200);
		}

		const result = await importPaymentMail(notionService, input.id, mail);
		const latestDate = mail.charges
			.map((charge) => charge.date)
			.sort()
			.at(-1);
		if (mail.kind === "confirmed" && latestDate) {
			await expirePendingExpenses(notionService, latestDate);
		}
		log("info", "payment_mail_imported", { requestId, mailId: input.id, kind: mail.kind, ...result });
		// 202 は、結びつく支出が届くまで同じメールを送り直してほしいという合図。
		return c.json({ success: true, status: "imported", kind: mail.kind, ...result }, result.waiting > 0 ? 202 : 200);
	} catch (error) {
		if (!(error instanceof PaymentMailFormatError)) {
			throw error;
		}
		log("error", "payment_mail_unreadable", { requestId, mailId: input.id, reason: error.message });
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

	const input = await readBody(c, cashMemoSchema, "金額を1円以上で入れてください。何も登録していません。");

	try {
		const result = await importCashMemo(createNotionServiceFromEnv(c.env), input);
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

	const input = await readBody(
		c,
		payPayCsvSchema,
		"PayPayの取引履歴のファイルを受け取れませんでした。何も登録していません。",
	);

	try {
		const result = await importPayPayCsv(createNotionServiceFromEnv(c.env), input.csv);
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
