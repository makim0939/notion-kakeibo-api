import type { Context } from "hono";
import type { ZodType } from "zod";
import { type FieldError, toFieldErrors } from "./response";

/** 受け取った内容が不正。app.onError が 400 にして返す。 */
export class InvalidRequestError extends Error {
	constructor(
		readonly code: "invalid_json" | "validation_error",
		message: string,
		readonly errors?: FieldError[],
	) {
		super(message);
		this.name = "InvalidRequestError";
	}
}

/** JSON のボディを読んで検証する。message を渡すと、項目ごとのメッセージの代わりに返す。 */
export async function readBody<T>(c: Context, schema: ZodType<T>, message?: string): Promise<T> {
	const body = await c.req.json().catch(() => undefined);
	if (body === undefined) {
		throw new InvalidRequestError("invalid_json", "リクエストボディが JSON として解釈できません。");
	}

	const parsed = schema.safeParse(body);
	if (!parsed.success) {
		const errors = toFieldErrors(parsed.error);
		throw new InvalidRequestError(
			"validation_error",
			message ?? errors[0]?.message ?? "リクエストが不正です。",
			errors,
		);
	}
	return parsed.data;
}
