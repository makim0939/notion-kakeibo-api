import { z } from "zod";

/** 現金のひとことメモ。 */
export const cashMemoSchema = z.object({
	text: z.string("text is required").trim().min(1, "text is required").max(1_000),
});

/** PayPay の取引履歴 CSV の中身。 */
export const payPayCsvSchema = z.object({
	csv: z.string("csv is required").min(1, "csv is required").max(2_000_000, "csv is too large"),
});
