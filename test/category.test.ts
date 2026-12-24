import { describe, expect, it } from "vitest";
import { buildCategoryIndex, decideCategory } from "../src/services/category";
import { createDescriber, importPaymentMail } from "../src/services/mail-import";
import { PENDING_NAME, UNNAMED_PAY_STORE } from "../src/services/merchant";
import type { CategoryHistoryRecord } from "../src/types/expense";
import { fakeStore } from "./fake-store";

const history = (...records: [string, string, string?][]): CategoryHistoryRecord[] =>
	records.map(([名前, カテゴリ, 照合キー]) => ({ 名前, カテゴリ, 照合キー }));

const describerFor = (records: CategoryHistoryRecord[]) =>
	createDescriber({ fetchExpenseCategoryRecords: async () => records });

describe("カテゴリの学習", () => {
	it("2文字以下の語は、語として一致したときだけ使う", () => {
		const index = buildCategoryIndex(history(["昼ごはん パン", "日用・食費"]));
		expect(decideCategory("損害保険ジャパン 保険料", index)).toBe("未分類");
		expect(decideCategory("パン", index)).toBe("日用・食費");
	});

	it("短い言葉は、別の言葉の一部には当てない", () => {
		const index = buildCategoryIndex();
		expect(["ガスト", "服部さん", "水道橋"].map((name) => decideCategory(name, index))).toEqual([
			"日用・食費",
			"未分類",
			"未分類",
		]);
		expect(["ガス", "8月 電気", "水道代", "洋服"].map((name) => decideCategory(name, index))).toEqual([
			"居住費",
			"居住費",
			"居住費",
			"生活費",
		]);
	});

	it("旅行中の買い物は旅行費にし、その言葉をふだんの買い物には広げない", () => {
		const index = buildCategoryIndex(
			history(["京都旅行 売店", "旅行費"], ["朝 売店", "日用・食費"], ["夜 売店", "日用・食費"]),
		);
		expect(decideCategory("大阪旅行 売店", index)).toBe("旅行費");
		expect(decideCategory("昼 売店", index)).toBe("日用・食費");
	});

	it("1人への送金や、買うものが毎回違う店の分類を、ほかの支出に広げない", async () => {
		const records = history(
			["PayPay送金 友人A", "遊び費"],
			["Amazon", "生活費", "確定:a#1 AMAZON.CO.JP"],
			[UNNAMED_PAY_STORE, "旅行費"],
		);
		const describe = await describerFor(records);
		expect(describe("PayPay送金 友人A").category).toBe("遊び費");
		expect(describe("PayPay送金 友人B").category).toBe("未分類");
		expect(describe("AMAZON.CO.JP").category).toBe("未分類");
		expect(describe("楽天ＳＰ 楽天ペイ加盟店").category).toBe("未分類");
	});

	it("名前も直された支出から、明細の店名でカテゴリを覚える", async () => {
		const describe = await describerFor(
			history(["ボルダリング", "遊び費", "速報:a#1\n確定:b#5 楽天ＳＰ 架空ジム２号店"]),
		);
		expect(describe("楽天ＳＰ 架空ジム２号店")).toMatchObject({ name: "架空ジム2号店", category: "遊び費" });
	});

	it("カテゴリが割れている店と、買うものが毎回違う店は、店名から決めない", async () => {
		const describe = await describerFor(
			history(
				["本", "仕事勉強費", "確定:a#1 AMAZON.CO.JP"],
				["誕生日", "遊び費", "確定:b#1 店A"],
				["服", "生活費", "確定:c#1 店A"],
			),
		);
		expect(describe("AMAZON.CO.JP")).toMatchObject({ name: "Amazon", category: "未分類" });
		expect(describe("店A").category).toBe("未分類");
	});

	it("仮の名前のまま分類された支出からは学ばない", async () => {
		const describe = await describerFor(history([PENDING_NAME, "旅行費"]));
		expect(describe("楽天カード 年会費").category).toBe("未分類");
	});

	it("本人が名前だけ付けた確認中の支出は、店名が届いたときに名前を変えずカテゴリを決める", async () => {
		const { store, rows } = fakeStore([
			{ name: "夕飯", amount: 928, date: "2026-12-20", category: "確認中", note: "速報:a#1" },
			{ name: "誕プレ", amount: 3521, date: "2026-12-20", category: "確認中", note: "速報:a#2" },
		]);
		await importPaymentMail(store, "b", {
			kind: "confirmed",
			charges: [
				{ date: "2026-12-20", merchant: "ﾊﾞﾛ-ﾐｽﾞﾎﾃﾝ", amount: 928 },
				{ date: "2026-12-20", merchant: "謎の店", amount: 3521 },
			],
		});
		expect(rows).toMatchObject([
			{ name: "夕飯", category: "日用・食費" },
			{ name: "誕プレ", category: "未分類" },
		]);
	});
});
