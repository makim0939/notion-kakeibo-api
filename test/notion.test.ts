import type { Client } from "@notionhq/client";
import { describe, expect, it } from "vitest";
import { createExpensePage, queryRecordedExpenses, updateExpensePage } from "../src/services/notion/expenses";

const notes = ["ひとこと", "PayPay:02432953696617717800 店", "速報:1a2929f93a9c2d88#仮1"];

function fakeNotion() {
	const written: string[] = [];
	const write = async ({
		properties,
	}: {
		properties: Record<string, { rich_text?: { text: { content: string } }[] }>;
	}) => {
		written.push(properties.照合キー?.rich_text?.[0]?.text.content ?? "");
		return { id: "new" };
	};
	const query = async () => ({
		has_more: false,
		results: notes.map((note, index) => ({
			id: `p${index}`,
			properties: {
				名前: { type: "title", title: [{ plain_text: "店" }] },
				金額: { type: "number", number: 100 },
				購入日: { type: "date", date: { start: "2026-12-24" } },
				照合キー: { type: "rich_text", rich_text: [{ plain_text: note }] },
			},
		})),
	});
	const client = { pages: { create: write, update: write }, dataSources: { query } } as unknown as Client;
	return { client, written };
}

describe("照合キー", () => {
	it("同じ文字列のまま読み書きできる", async () => {
		const { client, written } = fakeNotion();
		const recorded = await queryRecordedExpenses(client, "ds", "2026-12-01", "2027-01-01");
		expect(recorded.map(({ note }) => note)).toEqual(notes);

		const expense = { name: "店", amount: 100, paymentMethod: "現金" as const, date: "2026-12-24" };
		await createExpensePage(client, "db", { ...expense, note: notes[0] }, null);
		await updateExpensePage(client, "p0", { note: notes[1] });
		await updateExpensePage(client, "p0", { category: "生活費" });
		expect(written).toEqual([notes[0], notes[1], ""]);
	});
});
