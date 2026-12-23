import { z } from "zod";
import { amountSchema } from "./expense";

/** 現金の支出。名前と金額を分けて送るか、「ラーメン1000円」のようなひとことを text で送る。 */
export const cashMemoSchema = z.union(
	[
		z.object({ name: z.string().trim().max(200), amount: amountSchema }),
		z.object({ text: z.string().trim().min(1).max(1_000) }),
	],
	"name and amount, or text is required",
);

/** PayPay の取引履歴 CSV の中身。 */
export const payPayCsvSchema = z.object({
	csv: z.string("csv is required").min(1, "csv is required").max(2_000_000, "csv is too large"),
});
