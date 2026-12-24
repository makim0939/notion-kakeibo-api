import { z } from "zod";

/** 決済メールの取り込みリクエスト。 */
export const paymentMailSchema = z.object({
	// 備考に書く照合キーの一部になるので、区切り文字が混ざらない形に限る。
	id: z.string("id is required").regex(/^[\w-]{1,64}$/, "id must be alphanumeric"),
	from: z.string("from is required").min(1, "from is required").max(500),
	subject: z.string("subject is required").max(1_000),
	/** 届いた日時。本文に日付のない注文メールで使う。 */
	receivedAt: z.iso.datetime("receivedAt must be ISO 8601").optional(),
	body: z.string("body is required").min(1, "body is required").max(2_000_000, "body is too large"),
});
