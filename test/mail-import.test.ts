import { describe, expect, it } from "vitest";
import { parseCardNotification } from "../src/services/card-notification";
import type { MailImportStore } from "../src/services/mail-import";
import {
	EXPIRED_NAME,
	expirePendingExpenses,
	HOLD_NAME,
	importPaymentMail,
	importTap,
	PENDING_NAME,
} from "../src/services/mail-import";
import { resolveMerchant, UNNAMED_PAY_STORE } from "../src/services/merchant";
import { PaymentMailFormatError, parsePaymentMail } from "../src/services/payment-mail";
import { tapSchema } from "../src/validators/tap";
import { fakeStore } from "./fake-store";

const CARD = "楽天カード株式会社 <info@mail.rakuten-card.co.jp>";
const PAY = "楽天ペイ <no-reply@mail.pay.rakuten.co.jp>";

const row = (date: string, merchant: string, amount: string) =>
	`<tr><td>${date}</td><td>${merchant}</td><td><b>${amount}</b> 円</td></tr><tr><td>支払方法：1回 ｜ 支払月：2027/01 ｜ 利用者：本人</td></tr>`;

const confirmed = (body: string) => ({ id: "m1", from: CARD, subject: "カード利用のお知らせ(本人ご利用分)", body });

describe("parsePaymentMail", () => {
	it("確定版の複数の区分を読み、合計と照合する", () => {
		const mail = parsePaymentMail(
			confirmed(
				`<style>td{}</style><table><tr><td>ご利用日</td><td>ご利用先</td><td>ご利用金額</td></tr>${row("2026/12/06", "Ｓｕｉｃａチャージ（楽天ペイ）", "1,000")}${row("2026/12/14", "ﾃｽﾄ&amp;ｼﾖﾂﾌﾟ", "7,970")}<tr><td>合計</td><td>8,970 円</td></tr>${row("2026/12/06", "楽天ＳＰ　テスト店", "2,000")}<tr><td>合計 2,000 円</td></tr></table>`,
			),
		);
		expect(mail).toEqual({
			kind: "confirmed",
			charges: [
				{ date: "2026-12-06", merchant: "Ｓｕｉｃａチャージ（楽天ペイ）", amount: 1000 },
				{ date: "2026-12-14", merchant: "ﾃｽﾄ&ｼﾖﾂﾌﾟ", amount: 7970 },
				{ date: "2026-12-06", merchant: "楽天ＳＰ テスト店", amount: 2000 },
			],
		});
	});

	it("HTML の文字参照で書かれた店名と、返金の負の金額を読む", () => {
		const mail = parsePaymentMail(
			confirmed(
				`${row("2026/11/03", "楽天ＳＰ&nbsp;楽天ペイセブン&minus;イレ", "338")}${row("2026/11/04", "店&#8722;&#x41;", "&minus;100")}合計 238 円`,
			),
		);
		expect(mail?.charges).toEqual([
			{ date: "2026-11-03", merchant: "楽天ＳＰ 楽天ペイセブン−イレ", amount: 338 },
			{ date: "2026-11-04", merchant: "店−A", amount: -100 },
		]);
		expect(resolveMerchant(mail?.charges[0].merchant ?? "").name).toBe("セブンイレブン");
	});

	it("合計が合わない・明細がない確定版はエラーにする", () => {
		expect(() => parsePaymentMail(confirmed(`${row("2026/12/06", "店", "1,000")}合計 1,500 円`))).toThrow(
			PaymentMailFormatError,
		);
		expect(() => parsePaymentMail(confirmed("<p>書式が変わった</p>"))).toThrow(PaymentMailFormatError);
	});

	it("速報版と Suica を読む", () => {
		expect(
			parsePaymentMail({
				id: "m2",
				from: CARD,
				subject: "【速報版】カード利用のお知らせ(本人ご利用分)",
				body: "<td>2026/12/20</td><td>本人</td><td>18,000 円</td><td>2026/12/20</td><td>本人</td><td>928 円</td>",
			}),
		).toEqual({
			kind: "flash",
			charges: [
				{ date: "2026-12-20", merchant: null, amount: 18000 },
				{ date: "2026-12-20", merchant: null, amount: 928 },
			],
		});
		expect(
			parsePaymentMail({
				id: "m3",
				from: PAY,
				subject: "Suica入金（チャージ）完了のお知らせ",
				body: "<th>ご利用日時</th><td>2026/12/19(土) 21:09</td><th>金額</th><td>2,000円</td>",
			}),
		).toEqual({ kind: "suica", charges: [{ date: "2026-12-19", merchant: "Suicaチャージ", amount: 2000 }] });
	});

	it("宣伝メールと、差出人の違うメールは無視する", () => {
		expect(parsePaymentMail({ ...confirmed("x"), subject: "ポイント進呈" })).toBeNull();
		expect(parsePaymentMail({ ...confirmed("x"), from: "info@mail.rakuten-card.co.jp <evil@example.com>" })).toBeNull();
	});
});

describe("楽天ペイの店名", () => {
	const payBody = (card: string) =>
		`<p>ご利用店舗</p><td>テスト商店　駅前店</td><td>電話番号</td><td>000</td><td>ご利用日時</td><td>2026/12/06(日) 16:13</td><td>決済総額</td><td>&yen;1,500</td><td>クレジットカード</td><td>${card}</td>`;
	const pay = (card = "¥1,435") =>
		parsePaymentMail({
			id: "p",
			from: "楽天ペイ <no-reply@pay.rakuten.co.jp>",
			subject: "楽天ペイお支払い完了のお知らせ【楽天ペイアプリ】",
			body: payBody(card),
		});
	const order = () =>
		parsePaymentMail({
			id: "o",
			from: "order@mail.checkout.rakuten.co.jp",
			subject: "楽天ペイ 注文受付（自動配信メール）",
			body: "ご注文日： 2026-12-06 12:36:53<br>ご注文金額： 5,368円<br>お支払い金額： 5,000円<br>ご利用サイト： テスト通販<br>サイトURL： https://example.com/",
		});
	const imported = (mail: ReturnType<typeof pay>) => {
		if (mail === null) throw new Error("ignored");
		return mail;
	};

	it("店での支払いと、ネットの注文を読む。カードに請求されないぶんは除く", () => {
		expect(pay()).toEqual({
			kind: "pay",
			charges: [{ date: "2026-12-06", merchant: "テスト商店 駅前店", amount: 1435 }],
		});
		expect(pay("¥0")?.charges).toEqual([]);
		expect(order()).toEqual({
			kind: "order",
			charges: [{ date: "2026-12-06", merchant: "テスト通販", amount: 5000 }],
		});
	});

	it("店名をすぐに登録し、あとから店名なしの確定版が届いても名前は変わらない", async () => {
		const { store, rows } = fakeStore();
		await importPaymentMail(store, "p", imported(pay()));
		await importPaymentMail(store, "f", { kind: "flash", charges: [charge("2026-12-06", 1435)] });
		await importPaymentMail(store, "c", {
			kind: "confirmed",
			charges: [charge("2026-12-06", 1435, "楽天ＳＰ　楽天ペイ加盟店アプリ")],
		});
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ name: "テスト商店 駅前店", amount: 1435 });
	});

	it("店名のわからなかった支出に、あとから届いた支払い完了の店名を入れる", async () => {
		const { store, rows } = fakeStore();
		await importPaymentMail(store, "c", {
			kind: "confirmed",
			charges: [charge("2026-12-06", 1435, "楽天ＳＰ　楽天ペイ加盟店アプリ")],
		});
		expect(rows[0]).toMatchObject({ name: UNNAMED_PAY_STORE, category: "未分類" });
		await importPaymentMail(store, "p", imported(pay()));
		expect(rows).toHaveLength(1);
		expect(rows[0].name).toBe("テスト商店 駅前店");
	});

	it("ネットの注文は、カードの利用が届くまで登録せずに待ち、届いたら店名を入れる", async () => {
		const { store, rows } = fakeStore();
		expect(await importPaymentMail(store, "o", imported(order()))).toMatchObject({ created: 0, waiting: 1 });
		expect(rows).toHaveLength(0);
		await importPaymentMail(store, "f", { kind: "flash", charges: [charge("2026-12-06", 5000)] });
		expect(await importPaymentMail(store, "o", imported(order()))).toMatchObject({ matched: 1, waiting: 0 });
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ name: "テスト通販", category: "未分類" });
	});
});

describe("resolveMerchant", () => {
	it.each([
		["ﾏﾂｸｽﾊﾞﾘﾕﾄｳｶｲ(ｶ", "マックスバリュ", "日用・食費"],
		["ｽﾀ-ﾊﾞﾂｸｽｺ-ﾋ-ｼﾞﾔﾊﾟ", "スタバ", "遊び費"],
		["楽天ＳＰ　楽天ペイセブン−イレ", "セブンイレブン", "日用・食費"],
		["ﾃﾞｨ-ｴﾑｴﾑﾄﾞｯﾄｺﾑ", "DMMTV", "遊び費"],
		["ｶﾌﾞｼｷｶﾞｲｼﾔｲﾝﾌｵﾘﾂﾁ", "チャージスポット", "遊び費"],
		["GOOGLE YOUTUBE MU", "YoutubeMusic", "遊び費"],
		["楽天証券投信積立０．５％～", "投資信託", "投資"],
	])("%s は %s になる", (raw, name, category) => {
		expect(resolveMerchant(raw)).toEqual({ name, category });
	});

	it("規則にない店は整えた名前だけを返す", () => {
		expect(resolveMerchant("楽天ＳＰ　テスト　ﾊﾟﾝ")).toEqual({ name: "テスト パン" });
		expect(resolveMerchant("楽天ＳＰ　楽天ペイ加盟店")).toEqual({ name: UNNAMED_PAY_STORE });
	});
});

const charge = (date: string, amount: number, merchant: string | null = null) => ({ date, amount, merchant });

describe("importPaymentMail", () => {
	it("速報版で仮登録し、確定版で店名とカテゴリを埋める", async () => {
		const { store, rows } = fakeStore();
		await importPaymentMail(store, "a", { kind: "flash", charges: [charge("2026-12-06", 2427)] });
		expect(rows[0]).toMatchObject({ name: PENDING_NAME, category: "確認中" });

		const result = await importPaymentMail(store, "b", {
			kind: "confirmed",
			charges: [charge("2026-12-06", 2427, "ﾏﾂｸｽﾊﾞﾘﾕ")],
		});
		expect(result).toEqual({ created: 0, matched: 1, skipped: 0, waiting: 0 });
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ name: "マックスバリュ", category: "日用・食費" });
	});

	it("手入力やテンプレートの支出には結びつけるだけで、名前とカテゴリを変えない", async () => {
		const { store, rows } = fakeStore([{ name: "食材 スーパー", amount: 2427 }]);
		await importPaymentMail(store, "b", { kind: "confirmed", charges: [charge("2026-12-06", 2427, "ﾏﾂｸｽﾊﾞﾘﾕ")] });
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ name: "食材 スーパー", category: "日用・食費", note: "確定:b#1 ﾏﾂｸｽﾊﾞﾘﾕ" });
	});

	it("同じメールを送り直しても増えない。途中で失敗しても続きから入る", async () => {
		const { store, rows, failAfter } = fakeStore();
		const mail = {
			kind: "confirmed" as const,
			charges: [charge("2026-12-06", 127, "店"), charge("2026-12-06", 127, "店")],
		};
		failAfter(1);
		await expect(importPaymentMail(store, "a", mail)).rejects.toThrow();
		failAfter(10);
		expect(await importPaymentMail(store, "a", mail)).toEqual({ created: 1, matched: 0, skipped: 1, waiting: 0 });
		expect(await importPaymentMail(store, "a", mail)).toEqual({ created: 0, matched: 0, skipped: 2, waiting: 0 });
		expect(rows).toHaveLength(2);
	});

	it("同額が並ぶときは日付の近い組から1対1で結びつける", async () => {
		const { store, rows } = fakeStore([
			{ amount: 1000, date: "2026-12-05" },
			{ amount: 1000, date: "2026-12-06" },
		]);
		const result = await importPaymentMail(store, "a", {
			kind: "confirmed",
			charges: [charge("2026-12-06", 1000, "A"), charge("2026-12-04", 1000, "B"), charge("2026-12-06", 1000, "C")],
		});
		expect(result).toEqual({ created: 1, matched: 2, skipped: 0, waiting: 0 });
		expect(rows[1].note).toContain("A");
		expect(rows[0].note).toContain("B");
	});

	it("切りのよい金額は前後1日、端数のある金額は前後3日まで同じ支払いとみなす", async () => {
		const { store } = fakeStore([
			{ amount: 1000, date: "2026-12-06" },
			{ amount: 4510, date: "2026-12-06" },
			{ amount: 712, date: "2026-12-06" },
		]);
		const result = await importPaymentMail(store, "a", {
			kind: "confirmed",
			charges: [charge("2026-12-09", 1000, "A"), charge("2026-12-08", 4510, "B"), charge("2026-12-10", 712, "C")],
		});
		expect(result).toEqual({ created: 2, matched: 1, skipped: 0, waiting: 0 });
	});

	it("端数のある金額は、速報版と確定版なら前後7日まで結びつける", async () => {
		const { store } = fakeStore([{ name: PENDING_NAME, amount: 6968, date: "2026-12-03", note: "速報:a#1" }]);
		const result = await importPaymentMail(store, "b", {
			kind: "confirmed",
			charges: [charge("2026-12-07", 6968, "店")],
		});
		expect(result).toEqual({ created: 0, matched: 1, skipped: 0, waiting: 0 });
	});

	it("現金の支出には結びつけない", async () => {
		const { store } = fakeStore([{ amount: 2200, paymentMethod: "現金" }]);
		const result = await importPaymentMail(store, "a", {
			kind: "confirmed",
			charges: [charge("2026-12-06", 2200, "店")],
		});
		expect(result.created).toBe(1);
	});

	it("本人が付け直したカテゴリを、店の規則より優先する", async () => {
		const { store, rows } = fakeStore([], [{ 名前: "ZOZOTOWN", カテゴリ: "遊び費" }]);
		await importPaymentMail(store, "a", { kind: "confirmed", charges: [charge("2026-12-07", 6968, "ｿﾞｿﾞﾀｳﾝ")] });
		expect(rows[0]).toMatchObject({ name: "ZOZOTOWN", category: "遊び費" });
	});

	it("確定しないまま45日を過ぎた仮の支出は0円にし、元の金額を残す", async () => {
		const { store, rows } = fakeStore([
			{ name: PENDING_NAME, amount: 5000, date: "2026-11-01", note: "速報:a#1" },
			{ name: PENDING_NAME, amount: 5000, date: "2026-12-01", note: "速報:b#1" },
			{ name: "手入力", amount: 5000, date: "2026-11-01" },
		]);
		expect(await expirePendingExpenses(store, "2026-12-22")).toBe(1);
		expect(rows.map((expense) => expense.amount)).toEqual([0, 5000, 5000]);
		expect(rows[0]).toMatchObject({ name: EXPIRED_NAME, note: "速報:a#1\n速報時の金額 5000円" });
	});
});

describe("importTap", () => {
	// 日本時間の 2026-12-06 23:59:30。
	const paidAt = new Date("2026-12-06T14:59:30Z");
	const later = (seconds: number) => new Date(paidAt.getTime() + seconds * 1000);

	it("直後に店名とカテゴリつきで登録し、あとから届くメールでは増えない", async () => {
		const { store, rows } = fakeStore();
		expect(await importTap(store, { amount: 338, merchant: "セブン-イレブン" }, paidAt)).toBe("created");
		expect(rows[0]).toMatchObject({ name: "セブンイレブン", category: "日用・食費", date: "2026-12-06" });

		await importPaymentMail(store, "a", { kind: "flash", charges: [charge("2026-12-06", 338)] });
		await importPaymentMail(store, "b", { kind: "confirmed", charges: [charge("2026-12-11", 338, "ｾﾌﾞﾝ-ｲﾚﾌﾞﾝ")] });
		expect(rows).toHaveLength(1);
		expect(rows[0].name).toBe("セブンイレブン");
	});

	it("店名が渡らなければ店名待ちにし、確定版で埋める", async () => {
		const { store, rows } = fakeStore();
		await importTap(store, { amount: 338, merchant: null }, paidAt);
		expect(rows[0].name).toBe(PENDING_NAME);
		await importPaymentMail(store, "b", { kind: "confirmed", charges: [charge("2026-12-11", 338, "ﾛ-ｿﾝ")] });
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ name: "ローソン", category: "日用・食費" });
	});

	it("日付をまたいだ送り直しは増やさず、時間をあけた同額の支払いは別に登録する", async () => {
		const { store, rows } = fakeStore();
		const tap = { amount: 150, merchant: "ローソン" };
		await importTap(store, tap, paidAt);
		expect(await importTap(store, tap, later(60))).toBe("skipped");
		expect(await importTap(store, tap, later(600))).toBe("created");
		expect(rows).toHaveLength(2);

		const both = [charge("2026-12-06", 150), charge("2026-12-07", 150)];
		await importPaymentMail(store, "a", { kind: "flash", charges: both });
		expect(rows).toHaveLength(2);
	});

	it("ショートカットが渡す金額の書き方を読み、外貨は受け付けない", () => {
		expect(tapSchema.parse({ amount: "JP¥1,200", merchant: " " })).toEqual({ amount: 1200, merchant: null });
		expect(tapSchema.parse({ amount: "￥338" })).toEqual({ amount: 338, merchant: null });
		expect(tapSchema.safeParse({ amount: "$12" }).success).toBe(false);
	});
});

describe("楽天カードアプリの通知", () => {
	const used = (amount: string, at: string) => ({
		title: "カードのご利用がありました",
		body: `金額：${amount}円\n日時：${at}\nカード：楽天カード（Visa）`,
	});
	const receive = async (store: MailImportStore, amount: string, at: string) => {
		const parsed = parseCardNotification(used(amount, at));
		if (parsed === null) throw new Error("ignored");
		return importPaymentMail(store, parsed.id, { kind: "notification", charges: parsed.charges });
	};

	it("金額と日時を読み、宣伝は無視し、読めない利用通知はエラーにする", () => {
		expect(parseCardNotification(used("42,000", "2026/12/06 9:36"))).toEqual({
			id: "202612060936-42000",
			charges: [{ date: "2026-12-06", merchant: null, amount: 42000 }],
		});
		expect(parseCardNotification({ title: "会員のあなたへ", body: "エントリーで1ポイント" })).toBeNull();
		expect(() => parseCardNotification({ title: "カードのご利用がありました", body: "" })).toThrow(
			PaymentMailFormatError,
		);
	});

	it("直後に仮登録し、速報版・確定版では増えずに店名が入る", async () => {
		const { store, rows } = fakeStore();
		expect(await receive(store, "928", "2026/12/06 13:11")).toMatchObject({ created: 1 });
		expect(await receive(store, "928", "2026/12/06 13:11")).toMatchObject({ created: 0, skipped: 1 });
		await importPaymentMail(store, "a", { kind: "flash", charges: [charge("2026-12-06", 928)] });
		await importPaymentMail(store, "b", { kind: "confirmed", charges: [charge("2026-12-11", 928, "ﾛ-ｿﾝ")] });
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ name: "ローソン", category: "日用・食費", date: "2026-12-06" });
	});

	it("Suica のメールとはどちらが先でも1件になり、同じ日の2回のチャージは2件になる", async () => {
		const { store, rows } = fakeStore();
		const suica = { kind: "suica" as const, charges: [charge("2026-12-06", 1000, "Suicaチャージ")] };
		await receive(store, "1,000", "2026/12/06 08:10");
		await importPaymentMail(store, "s1", suica);
		await importPaymentMail(store, "s2", suica);
		await receive(store, "1,000", "2026/12/06 20:48");
		expect(rows.map((row) => row.name)).toEqual(["モバスイ チャージ", "モバスイ チャージ"]);
	});

	it("別の日の同額の支出には結びつけない", async () => {
		const { store, rows } = fakeStore([{ amount: 1000, date: "2026-12-05" }]);
		await receive(store, "1,000", "2026/12/06 08:10");
		expect(rows).toHaveLength(2);
	});

	describe("1,980円の仮押さえ", () => {
		const SPOT = "ｶﾌﾞｼｷｶﾞｲｼﾔｲﾝﾌｵﾘﾂﾁ";
		const confirm = (store: MailImportStore, id: string, ...charges: ReturnType<typeof charge>[]) =>
			importPaymentMail(store, id, { kind: "confirmed", charges });

		it("同じ日に2回借りても、見込みで登録してから実際の料金に直す", async () => {
			const { store, rows } = fakeStore();
			await receive(store, "1,980", "2026/12/06 08:20");
			await receive(store, "1,980", "2026/12/06 19:05");
			expect(rows[0]).toMatchObject({ name: HOLD_NAME, amount: 275, category: "遊び費" });

			const held = [charge("2026-12-06", 1980), charge("2026-12-06", 1980)];
			await importPaymentMail(store, "a", { kind: "flash", charges: held });
			await confirm(store, "b", charge("2026-12-06", 165, SPOT), charge("2026-12-06", 385, SPOT));
			expect(rows.map(({ name, amount }) => [name, amount])).toEqual([
				["チャージスポット", 165],
				["チャージスポット", 385],
			]);
		});

		it("本当の1,980円の買い物は、店名・カテゴリ・金額を確定版で直す", async () => {
			const { store, rows } = fakeStore();
			await importPaymentMail(store, "a", {
				kind: "flash",
				charges: [charge("2026-12-02", 1980), charge("2026-12-04", 1980)],
			});
			// 買い物の計上日は、別の日の仮押さえと重なることがある。
			await confirm(store, "b", charge("2026-12-04", 1980, "ﾛ-ｿﾝ"), charge("2026-12-04", 275, SPOT));
			expect(rows.map(({ name, amount, category }) => [name, amount, category])).toEqual([
				["ローソン", 1980, "日用・食費"],
				["チャージスポット", 275, "遊び費"],
			]);
		});

		it("仮押さえを数えずに取り込んだ過去の速報を送り直しても、増えない", async () => {
			const { store, rows } = fakeStore([
				{ name: "A", amount: 4426, note: "速報:a#1" },
				{ name: "B", amount: 750, note: "速報:a#2" },
				{ name: "チャージスポット", amount: 165, note: `確定:b#1 ${SPOT}` },
			]);
			const charges = [4426, 1980, 750].map((amount) => charge("2026-12-06", amount));
			const result = await importPaymentMail(store, "a", { kind: "flash", charges });
			expect(result).toEqual({ created: 0, matched: 1, skipped: 2, waiting: 0 });
			expect(rows[2]).toMatchObject({ name: "チャージスポット", amount: 165 });
		});

		it("本人が直した行は上書きせず、確定しなければ0円にする", async () => {
			const { store, rows } = fakeStore();
			await receive(store, "1,980", "2026/10/01 08:20");
			await receive(store, "1,980", "2026/12/06 08:20");
			Object.assign(rows[1], { name: "ランチ", amount: 1980 });
			await confirm(store, "b", charge("2026-12-06", 1980, "ﾛ-ｿﾝ"));
			await expirePendingExpenses(store, "2026-12-06");
			expect(rows).toHaveLength(2);
			expect(rows[0]).toMatchObject({ name: EXPIRED_NAME, amount: 0 });
			expect(rows[0].note).toContain("1980円");
			expect(rows[1].name).toBe("ランチ");
		});
	});
});
