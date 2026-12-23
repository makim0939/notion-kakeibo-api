import { z } from "zod";

/** 空欄は「変更しない」。0円は正しい残高なので受け付ける。 */
const yenSchema = z.number().int().min(0).max(1_000_000_000).optional();

/** 月次の入力リクエスト。 */
export const monthlyInputSchema = z
	.object({
		month: z.string("month is required").regex(/^\d{4}-(0[1-9]|1[0-2])$/, "month must be YYYY-MM"),
		salary: yenSchema,
		bonus: yenSchema,
		savings: yenSchema,
		investment: yenSchema,
	})
	.refine(
		({ salary, bonus, savings, investment }) =>
			[salary, bonus, savings, investment].some((value) => value !== undefined),
		"at least one amount is required",
	);

export type MonthlyInput = z.infer<typeof monthlyInputSchema>;
