import { describe, expect, it } from "vitest";
import { importPayPayCsv } from "../src/services/paypay-csv";
import { importPayPayNotice, parsePayPayNotice } from "../src/services/paypay-notification";
import { fakeStore } from "./fake-store";

// 店での残高払いは実際の文面の形。ほかは、公開情報から考えた言い方。
const NOW = new Date("2026-12-24T03:04:00Z");
const TODAY = "2026-12-24";
const read = (title: string, body: string) => parsePayPayNotice({ title, body }, NOW);
const send = (store: Parameters<typeof importPayPayNotice>[0], title: string, body: string, now = NOW) => {
	const notice = parsePayPayNotice({ title, body }, now);
	if (!notice) throw new Error("ignored");
	return importPayPayNotice(store, notice, { title, body }, now);
};
const HEADER =
	"取引日,出金金額（円）,入金金額（円）,海外出金金額,通貨,変換レート（円）,利用国,取引内容,取引先,取引方法,支払い区分,利用者,取引番号";
const csv = (...rows: [string, number, string, string][]) =>
	[
		HEADER,
		...rows.map(([date, paid, store, id]) => `${date} 12:00:00,${paid},-,-,-,-,-,支払い,${store},PayPay残高,-,-,${id}`),
	].join("\n");

describe("parsePayPayNotice", () => {
	it.each([
		["PayPay", "パン屋に580円支払いました", "パン屋", 580],
		["PayPay", "パン屋で1,580円のお支払いが完了しました", "パン屋", 1580],
		["支払いが完了しました。", "店舗名：パン屋 - 駅前店\n金額：1,580円\n支払日：2026/12/24", "パン屋", 1580],
		["お支払いが完了しました", "580円", null, 580],
		["PayPay", "たろうさんから3,000円を受け取りました", "PayPay受け取り たろう", -3000],
		["PayPay", "たろうさんに990円を送りました", "PayPay送金 たろう", 990],
		["お支払いが完了しました", "580円 残高1,200円", null, null],
	])("%s / %s を読む", (title, body, merchant, amount) => {
		expect(read(title, body)).toMatchObject({ merchant, amount, date: TODAY });
	});

	it("店での残高払いの、実際の文面の形を読む", () => {
		const body = "取引が完了しました。\n金額：580 円\n取引番号：01234567890123456789\n店舗名：パン屋";
		expect(read("PayPay", body)).toMatchObject({
			merchant: "パン屋",
			amount: 580,
			date: TODAY,
			transactionId: "01234567890123456789",
		});
	});

	it.each([
		["PayPay", "5,000円が届いています"],
		["PayPay", "たろうさんからの5,000円を受け取りますか？"],
		["PayPay", "10,000円のチャージが完了しました"],
		["おトクな情報", "対象のお店でのお支払いで最大1,000円相当戻ってくる"],
		["ご請求金額のお知らせ", "お支払い予定額は12,000円です"],
		["お支払いが完了しました", "店舗名：本屋\n金額：900円\nお支払い方法：VISA 1234"],
	])("%s / %s は登録しない", (title, body) => {
		expect(read(title, body)).toBeNull();
	});
});

describe("PayPay の通知と取引履歴", () => {
	it("通知で登録した支出に CSV を結びつけ、漏れていた分だけを足す", async () => {
		const { store, rows } = fakeStore();
		await send(store, "PayPay", "パン屋に580円支払いました");
		await send(store, "お支払いが完了しました", "580円", new Date("2026-12-24T05:00:00Z"));
		rows[0].amount = 290; // 割り勘で直した

		const file = csv(
			["2026/12/24", 580, "本屋", "2"],
			["2026/12/24", 580, "パン屋", "1"],
			["2026/12/24", 700, "食堂", "3"],
		);
		expect(await importPayPayCsv(store, file)).toMatchObject({ created: 1, matched: 2 });
		expect(rows).toHaveLength(3);
		expect(rows[0]).toMatchObject({ name: "パン屋", amount: 290 });
		expect(rows[1]).toMatchObject({ name: "本屋", amount: 580 });
		expect(await importPayPayCsv(store, file)).toMatchObject({ created: 0, skipped: 3 });
	});

	it("同じ通知が2回届いても増えない", async () => {
		const { store, rows } = fakeStore();
		await send(store, "PayPay", "パン屋に580円支払いました");
		expect(await send(store, "PayPay", "パン屋に580円支払いました")).toEqual({ status: "skipped" });
		expect(rows).toHaveLength(1);
	});

	it("取引番号があれば、CSV と番号で照合する", async () => {
		const { store, rows } = fakeStore();
		await send(store, "取引が完了しました", "店舗名：パン屋\n金額：580円\n取引番号：0123");
		expect(await importPayPayCsv(store, csv(["2026/12/24", 580, "パン屋", "0123"]))).toMatchObject({ skipped: 1 });
		expect(rows).toHaveLength(1);
	});

	it("送った知らせと、相手が受け取った知らせを1件にする", async () => {
		const { store, rows } = fakeStore();
		await send(store, "PayPay", "たろうさんに990円を送りました");
		expect(await send(store, "PayPay", "たろうさんが990円を受け取りました")).toEqual({ status: "skipped" });
		expect(rows).toHaveLength(1);
	});

	it("金額を読めない通知は、文面を残して0円にする", async () => {
		const { store, rows } = fakeStore();
		expect(await send(store, "お支払いが完了しました", "580円 残高1,200円")).toEqual({ status: "unreadable" });
		expect(rows[0]).toMatchObject({ amount: 0, category: "確認中" });
		expect(rows[0].note).toContain("580円 残高1,200円");
		// 0円の行は、あとから届く CSV の相手にならない。
		expect(await importPayPayCsv(store, csv(["2026/12/24", 580, "パン屋", "1"]))).toMatchObject({ created: 1 });
	});
});
