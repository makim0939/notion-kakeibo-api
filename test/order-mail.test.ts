import { describe, expect, it } from "vitest";
import { importPaymentMail } from "../src/services/mail-import";
import { PENDING_NAME } from "../src/services/merchant";
import { importOrderMail, parseOrderMail } from "../src/services/order-mail";
import { fakeStore } from "./fake-store";

// 実際のメールの並びに合わせた、架空の注文。
const MAILS = {
	labeled: {
		from: "InFRAME <noreply@shop-inframe.jp>",
		subject: "［テスト窯］ご注文ありがとうございました。商品の発送をお待ちください。",
		body: "■ 注文商品\n商品名　　　　　： 茶香炉（おうち）- シロ※抗菌 （ ¥7,000 ）\n価格・個数　　　： ¥7000 × 1\n注文日時　： 2026年 12月12日 19:42\n商品合計　　　　： ¥ 7,000\n送料合計　　　　： ¥ 970\n合計金額　　　　： ¥ 7,970",
	},
	quoted: {
		from: "ヨドバシ・ドット・コム <thanks_gochuumon@yodobashi.com>",
		subject: "ヨドバシ・ドット・コム：ご注文ありがとうございます",
		body: "【ご注文金額】今回のお買い物合計金額　　　　 3,218 円\n・クレジットカードでのお支払い　　 3,218 円\n【ご注文商品】\n・「テストプレート」\n　配達希望日：2026年12月21日\n　合計 1 点　 2,290 円\n・「テストガス」\n　配達希望日：2026年12月21日\n　合計 1 点　 928 円\n・配達料金：　　0 円",
	},
	numbered: {
		from: "info@ml.yamada-denki.jp",
		subject: "[ヤマダ]ご注文を受け付けました",
		body: "【ご注文明細】\n1.テストドライヤー\n価格：￥40,350 x 数量：1 = 合計：￥40,350\n2.保証5年\n価格：￥2,018 x 数量：1 = 合計：￥2,018\n【お買上金額】\n商品金額合計：￥42,368\n注文金額合計：￥42,368",
	},
	counted: {
		from: "テストコスメ <cus@example.com>",
		subject: "テスト【公式HP】ご注文ありがとうございます。",
		body: "<table><tr><td><span>ブラシ × 1</span><br><span>ピンク</span></td><td>¥3,960</td></tr><tr><td><span>くし × 1</span></td><td>¥2,970</td></tr></table><table><tr><td>小計</td><td>¥6,930</td></tr><tr><td>合計</td><td>¥7,810 JPY</td></tr></table>",
	},
	quantityBelow: {
		from: '"Amazon.co.jp" <auto-confirm@amazon.co.jp>',
		subject: "注文済み: 「テスト USBハブ...」",
		body: "<div>テスト USBハブ 5...</div><div>数量: 1</div><div>￥1,490</div><table><tr><td>合計</td><td>￥1,490</td></tr></table><div>おすすめ商品</div><div>￥4,050.</div>",
	},
	rakuten: {
		from: "楽天市場 <order@rakuten.co.jp>",
		subject: "【楽天市場】注文内容ご確認（自動配信メール）",
		body: "<p>問い合わせフォームから連絡</p><p>【ふるさと納税】天然水 ペットボトル【550ml×24本入】: 水 (water-24)</p><p>１．用途：森林</p><p>お礼品情報の「配送外のエリア」に該当しないことを確認した。：はい</p><p>お届けの目安：下記</p><p>10,000円 x 1個 = 10,000円</p><p>送料 0（円）</p><p>支払い金額   10,000（円）</p>",
	},
	table: {
		from: "日本マクドナルド <noreply@nsp.mdj.jp>",
		subject: "【モバイルオーダー】ご注文ありがとうございます",
		body: "<tr><td>数量</td><td>品目</td><td>価格</td></tr><tr><td>1</td><td>マフィン セット</td><td>¥570</td></tr><tr><td>合計</td><td>¥570</td></tr>",
	},
	nextLine: {
		from: "Nintendo <no-reply@accounts.nintendo.com>",
		subject: "[ご利用明細] 商品のご購入",
		body: "○ご購入商品:\nテストのゲーム\nお支払い合計金額:\n1,230円　 (内税　112円)",
	},
};
const read = (key: keyof typeof MAILS) => {
	const order = parseOrderMail(MAILS[key]);
	if (!order) throw new Error("ignored");
	return order;
};
const AT = new Date("2026-12-12T10:42:00Z");
const auto = (amount: number, date = "2026-12-12") => ({
	name: PENDING_NAME,
	category: "確認中",
	amount,
	date,
	note: `速報:f${amount}#1 ${amount}円`,
});

describe("parseOrderMail", () => {
	it.each([
		["labeled", "テスト窯", [7970], ["茶香炉(おうち)- シロ※抗菌 ( ¥7,000 )"]],
		["quoted", "ヨドバシ", [3218], ["テストプレート", "テストガス"]],
		["numbered", "ヤマダウェブコム", [42368], ["テストドライヤー", "保証5年"]],
		["counted", "テストコスメ", [7810], ["ブラシ", "くし"]],
		["quantityBelow", "Amazon", [1490], ["テスト USBハブ 5..."]],
		["rakuten", "楽天市場", [10000], ["【ふるさと納税】天然水 ペットボトル【550ml×24本入】: 水"]],
		["table", "マクドナルド", [570], ["マフィン セット"]],
		["nextLine", "Nintendo", [1230], ["テストのゲーム"]],
	] as const)("%s を読む", (key, site, totals, names) => {
		const order = read(key);
		expect(order).toMatchObject({ site, totals });
		expect(order.items.map((item) => item.name)).toEqual(names);
	});

	it("発送の知らせ、宣伝、品名のないメールは読まない", () => {
		const { from, body } = MAILS.labeled;
		expect(parseOrderMail({ from, body, subject: "［テスト窯］ご注文の商品を発送いたしました" })).toBeNull();
		expect(parseOrderMail({ from, body, subject: "ご購入に使えるクーポン" })).toBeNull();
		expect(parseOrderMail({ from, body: "合計 1,000円", subject: "ご注文ありがとうございます" })).toBeNull();
	});
});

describe("importOrderMail", () => {
	it("カードの利用が届くまで待ち、届いたら品名と店を入れる。確定版が届いても名前は残る", async () => {
		const { store, rows } = fakeStore();
		expect(await importOrderMail(store, "o", read("labeled"), AT)).toEqual({ status: "waiting" });
		await importPaymentMail(store, "f", {
			kind: "flash",
			charges: [{ date: "2026-12-12", merchant: null, amount: 7970 }],
		});
		expect(await importOrderMail(store, "o", read("labeled"), AT)).toEqual({ status: "named" });
		expect(rows[0]).toMatchObject({ name: "茶香炉(おうち)- シロ（テスト窯）", category: "確認中" });
		await importPaymentMail(store, "c", {
			kind: "confirmed",
			charges: [{ date: "2026-12-12", merchant: "ｲﾝﾌﾚ-ﾑ", amount: 7970 }],
		});
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ name: "茶香炉(おうち)- シロ（テスト窯）", category: "未分類" });
	});

	it("明細の店名のままの支出は置き換え、本人が付けた名前は変えない", async () => {
		const note = "速報:a#1\n確定:b#4 ｲﾝﾌﾚ-ﾑ";
		const { store, rows } = fakeStore([{ ...auto(7970), name: "インフレーム", category: "未分類", note }]);
		await importOrderMail(store, "o", read("labeled"), AT);
		expect(rows[0].name).toBe("茶香炉(おうち)- シロ（テスト窯）");

		const own = fakeStore([{ ...auto(7970), name: "お香", note }]);
		expect(await importOrderMail(own.store, "o", read("labeled"), AT)).toEqual({ status: "named" });
		expect(own.rows[0].name).toBe("お香");
	});

	it("品名の前の宣伝は除き、品名の中の数字は残す", async () => {
		const { store, rows } = fakeStore([auto(5000)]);
		const items = [{ name: "【ふるさと納税】\\総合1位獲得/累計100万個 ハンバーグ 200g", price: 5000 }];
		await importOrderMail(store, "o", { site: "楽天市場", totals: [5000], items }, AT);
		expect(rows[0].name).toBe("【ふるさと納税】ハンバーグ 200g（楽天市場）");
	});

	it("商品ごとに分けて請求されても、それぞれに品名を入れる", async () => {
		const { store, rows } = fakeStore([auto(928), auto(2290)]);
		await importOrderMail(store, "o", read("quoted"), AT);
		expect(rows.map(({ name }) => name)).toEqual(["テストガス（ヨドバシ）", "テストプレート（ヨドバシ）"]);
	});

	it("切りのよい金額は、日付が離れていれば結びつけない。Suica にも付けない", async () => {
		const { store, rows } = fakeStore([
			auto(10000, "2026-12-16"),
			{ ...auto(10000), name: "モバスイ チャージ", note: "Suica:s#1 Suicaチャージ\n確定:c#1 Ｓｕｉｃａチャージ" },
		]);
		await importOrderMail(store, "o", read("rakuten"), AT);
		expect(rows.map(({ name }) => name)).toEqual([PENDING_NAME, "モバスイ チャージ"]);
	});
});
