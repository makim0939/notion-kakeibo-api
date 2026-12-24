import { describe, expect, it } from "vitest";
import worker from "../src/index";

const env = { API_KEY: "test-key" };
const post = (path: string, body: string, key = "test-key") =>
	worker.fetch(
		new Request(`https://example.com${path}`, { method: "POST", body, headers: { "X-API-Key": key } }),
		env as never,
		{} as never,
	);

const PATHS = ["/expenses", "/imports/notification", "/imports/mail", "/imports/cash", "/imports/paypay", "/monthly"];

describe("API の入口", () => {
	it.each(PATHS)("%s は、鍵が違えば 401、内容が不正なら 400 を返す", async (path) => {
		expect((await post(path, "{}", "wrong")).status).toBe(401);
		expect(await (await post(path, "not json")).json()).toMatchObject({ success: false, code: "invalid_json" });

		const invalid = await post(path, "{}");
		expect(invalid.status).toBe(400);
		expect(await invalid.json()).toMatchObject({ success: false, code: "validation_error" });
	});
});
