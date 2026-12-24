import { describe, expect, it } from "vitest";
import { importCashMemo, parseCashMemo, toCashMemo } from "../src/services/cash-memo";
import { importPaymentMail } from "../src/services/mail-import";
import { importPayPayCsv, parsePayPayCsv } from "../src/services/paypay-csv";
import { cashMemoSchema } from "../src/validators/text-import";
import { fakeStore } from "./fake-store";

// 2026-12-23 は水曜日。
const TODAY = "2026-12-23";
const NOW = new Date("2026-12-23T03:00:00Z");

describe("parseCashMemo", () => {
	it.each([
		["ラーメン1000円", [[TODAY, "ラーメン", 1000]]],
		["ラーメン 1,000", [[TODAY, "ラーメン", 1000]]],
		["ラーメンで¥１２００", [[TODAY, "ラーメン", 1200]]],
		["5千円", [[TODAY, "現金", 5000]]],
		["飲み会1万2千500円", [[TODAY, "飲み会", 12500]]],
		[
			"昨日ラーメン1000円床屋5000円、今日はパン500円です。",
			[
				["2026-12-22", "ラーメン", 1000],
				["2026-12-22", "床屋", 5000],
				[TODAY, "パン", 500],
			],
		],
		["土曜日の昼ごはん800円", [["2026-12-19", "昼ごはん", 800]]],
		["水曜 パン300円", [[TODAY, "パン", 300]]],
		["12月20日 床屋5000円", [["2026-12-20", "床屋", 5000]]],
		["12/30 お土産700円", [["2026-12-30", "お土産", 700]]],
	])("%s", (text, expected) => {
		expect(parseCashMemo(text, TODAY).map(({ date, name, amount }) => [date, name, amount])).toEqual(expected);
	});

	it.each([
		"ラーメン",
		"ラーメン1000円、床屋",
		"ラーメン1000 パン500",
		"1.5万円",
		"返金-500円",
		"13月40日 パン300円",
		"、",
	])("%s は登録せずエラーにする", (text) => {
		expect(() => parseCashMemo(text, TODAY)).toThrow();
	});
});

describe("toCashMemo", () => {
	it.each([
		["ラーメン", TODAY, "ラーメン"],
		["100均", TODAY, "100均"],
		["昨日 床屋", "2026-12-22", "床屋"],
		["明日 たこやき", "2026-12-24", "たこやき"],
		["明後日の昼ごはん", "2026-12-25", "昼ごはん"],
		["明日葉の天ぷら", TODAY, "明日葉の天ぷら"],
		["12/31 そば", "2026-12-31", "そば"],
		["1/3 初詣", "2027-01-03", "初詣"],
		["10/5 床屋", "2026-10-05", "床屋"],
		["土曜の昼ごはん", "2026-12-19", "昼ごはん"],
		["日曜日昼ごはん", "2026-12-20", "昼ごはん"],
		["日曜大工 木材", TODAY, "日曜大工 木材"],
		["3日前 床屋", "2026-12-20", "床屋"],
		["先週 床屋", "2026-12-16", "床屋"],
		["先週の土曜 床屋", "2026-12-19", "床屋"],
		["先週の日曜日 床屋", "2026-12-20", "床屋"],
		["先週の月曜 床屋", "2026-12-14", "床屋"],
		["", TODAY, "現金"],
	])("名前「%s」", (name, date, expected) => {
		const input = cashMemoSchema.parse({ name, amount: "1000" });
		expect("name" in input && toCashMemo(input, TODAY)).toEqual({ date, name: expected, amount: 1000 });
	});

	it("読めない先の日付は、今日の支出にしない", () => {
		expect(() => toCashMemo({ name: "来週 床屋", amount: 5000 }, TODAY)).toThrow("先の日付");
	});

	it("金額がない・0円は受け付けない", () => {
		for (const input of [{ name: "ラーメン" }, { name: "ラーメン", amount: "" }, { name: "ラーメン", amount: 0 }, {}]) {
			expect(cashMemoSchema.safeParse(input).success).toBe(false);
		}
	});
});

describe("importCashMemo", () => {
	it("現金として登録し、送り直しても増えない", async () => {
		const { store, rows } = fakeStore([], [{ 名前: "床屋", カテゴリ: "生活費" }]);
		const first = await importCashMemo(store, { text: "床屋5000円、ラーメン1000円" }, NOW);
		expect(first).toMatchObject({
			created: 2,
			message: "12/23 床屋 5,000円（生活費）\n12/23 ラーメン 1,000円（日用・食費）",
		});
		expect(rows[0]).toMatchObject({ date: TODAY, amount: 5000, paymentMethod: "現金", category: "生活費" });
		expect(await importCashMemo(store, { text: "床屋5000円、ラーメン1000円" }, NOW)).toMatchObject({
			created: 0,
			skipped: 2,
		});
	});
});

const HEADER =
	"取引日,出金金額（円）,入金金額（円）,海外出金金額,通貨,変換レート（円）,利用国,取引内容,取引先,取引方法,支払い区分,利用者,取引番号";
const line = (date: string, paid: string, type: string, merchant: string, method: string, id: string) =>
	`${date} 12:34:56,${paid},-,-,-,-,-,${type},${merchant},${method},-,-,${id}`;

describe("PayPay の取引履歴", () => {
	it("支払い・送金・受け取りを読み、ほかの取引は件数を返す", () => {
		const csv = [
			`\uFEFF${HEADER}`,
			line("2026/12/20", '"1,200"', "支払い", '"店, ""本店"""', "PayPay残高", "003"),
			line("2026/12/19", "580", "支払い", "パン屋 - 駅前店", '"PayPayポイント (80円), PayPay残高 (500円)"', "002"),
			line("2026/12/16", '"1,500"', "送った金額", "友人", "PayPay残高", "005"),
			line("2026/12/16", '-,"3,000"', "受け取った金額", "友人", "PayPay残高", "004").replace(
				",-,-,-,-,-,受",
				",-,-,-,-,受",
			),
			line("2026/12/18", "900", "支払い", "本屋", "VISA 1234", "001"),
			line("2026/12/17", "-", "チャージ", "-", "銀行", "000"),
			"",
		].join("\r\n");
		expect(parsePayPayCsv(csv)).toEqual({
			payments: [
				{ id: "005", date: "2026-12-16", merchant: "PayPay送金 友人", amount: 1500 },
				{ id: "004", date: "2026-12-16", merchant: "PayPay受け取り 友人", amount: -3000 },
				{ id: "002", date: "2026-12-19", merchant: "パン屋", amount: 580 },
				{ id: "003", date: "2026-12-20", merchant: '店, "本店"', amount: 1200 },
			],
			others: { カードでの支払い: 1, チャージ: 1 },
		});
	});

	it("列が足りない・金額が読めないときはエラーにする", () => {
		expect(() => parsePayPayCsv("取引日,金額\n2026/12/20,100")).toThrow();
		expect(() => parsePayPayCsv(`${HEADER}\n${line("2026/12/20", "-", "支払い", "店", "PayPay残高", "1")}`)).toThrow();
	});

	it("手入力の支出には結びつけ、同じ CSV を送り直しても増えない", async () => {
		const { store, rows } = fakeStore([
			{ name: "昼ごはん", amount: 700, date: "2026-12-19", paymentMethod: "現金" },
			{ name: "まだメールの届いていないカード払い", amount: 300, date: "2026-12-20" },
		]);
		const csv = [
			HEADER,
			line("2026/12/20", "300", "支払い", "パン屋", "PayPay残高", "2"),
			line("2026/12/20", "700", "支払い", "食堂", "PayPay残高", "1"),
		].join("\n");
		expect(await importPayPayCsv(store, csv)).toMatchObject({ created: 1, matched: 1, skipped: 0, remaining: 0 });
		expect(rows[0]).toMatchObject({ name: "昼ごはん", note: "PayPay:1" });
		expect(rows[2]).toMatchObject({ name: "パン屋", amount: 300, paymentMethod: "PayPay" });
		expect(await importPayPayCsv(store, csv)).toMatchObject({
			created: 0,
			skipped: 2,
			message: "PayPayを0件登録しました（2件は登録済み）",
		});

		// カードのメールが、同じ金額の PayPay の支出を取らない。
		await importPaymentMail(store, "m", {
			kind: "confirmed",
			charges: [{ date: "2026-12-20", merchant: "本屋", amount: 300 }],
		});
		expect(rows).toHaveLength(3);
		expect(rows[1].note).toContain("本屋");
	});

	it("件数が多いときは、送り直すと続きから登録する", async () => {
		const { store, rows } = fakeStore();
		const csv = [
			HEADER,
			...Array.from({ length: 35 }, (_, i) => line("2026/12/20", `${100 + i}`, "支払い", "店", "PayPay残高", `n${i}`)),
		].join("\n");
		expect(await importPayPayCsv(store, csv)).toMatchObject({ created: 30, remaining: 5 });
		expect(await importPayPayCsv(store, csv)).toMatchObject({ created: 5, skipped: 30, remaining: 0 });
		expect(rows).toHaveLength(35);
	});
});
