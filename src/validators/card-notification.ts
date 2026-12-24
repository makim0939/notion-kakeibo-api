import { z } from "zod";

/** 楽天カードと PayPay のアプリの通知の取り込みリクエスト。ショートカットの「通知」オートメーションが送る。 */
export const cardNotificationSchema = z.object({
	title: z.string("title is required").max(1_000),
	body: z.string("body is required").max(10_000),
});
