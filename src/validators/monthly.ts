import { z } from "zod";

const AMOUNT_MESSAGE = "金額は0以上の整数で入れてください。";

/**
 * 省いた項目は「変更しない」、null は「空欄に戻す」。0円は正しい残高なので受け付ける。
 * Apps Script を通すと null の項目が消えるので、画面は空文字で送る。
 */
const yenSchema = z.preprocess(
	(value) => (value === "" ? null : value),
	z
		.number(AMOUNT_MESSAGE)
		.int(AMOUNT_MESSAGE)
		.min(0, AMOUNT_MESSAGE)
		.max(1_000_000_000, "金額の桁が多すぎます。")
		.nullable()
		.optional(),
);

/** 月次の入力リクエスト。 */
export const monthlyInputSchema = z
	.object({
		month: z.string("月を選んでください。").regex(/^\d{4}-(0[1-9]|1[0-2])$/, "月を選んでください。"),
		salary: yenSchema,
		bonus: yenSchema,
		savings: yenSchema,
		investment: yenSchema,
	})
	.refine(
		({ salary, bonus, savings, investment }) =>
			[salary, bonus, savings, investment].some((value) => value !== undefined),
		"金額を1つ以上入れてください。",
	);

export type MonthlyInput = z.infer<typeof monthlyInputSchema>;
