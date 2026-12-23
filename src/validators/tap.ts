import { z } from "zod";
import { amountSchema } from "./expense";

/** タッチ決済の登録リクエスト。ショートカットの「取引」オートメーションが送る。 */
export const tapSchema = z.object({
	amount: amountSchema,
	// 店名は端末から渡らないことがある。空なら店名待ちとして登録し、確定版のメールで埋める。
	merchant: z
		.string()
		.trim()
		.max(500)
		.nullish()
		.transform((value) => value || null),
});
