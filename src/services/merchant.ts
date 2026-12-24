import { normalizeText } from "../lib/text";
import type { ExpenseCategory } from "../types/expense";

/** 充電器レンタルの支出名。仮押さえの照合にも使う。 */
export const CHARGING_SPOT = "チャージスポット";

/** 楽天ペイの一部の店は、明細に店名が載らない。店名は楽天ペイアプリの履歴でわかる。 */
export const UNNAMED_PAY_STORE = "楽天ペイ（店名はアプリの履歴に）";

/** 店名がまだわからない支出の仮の名前。確定版が届くと店名に置き換わる。 */
export const PENDING_NAME = "楽天カード（店名待ち）";

/** チャージスポットの仮押さえとみて、料金を見込みで入れた支出の名前。 */
export const HOLD_NAME = `${CHARGING_SPOT}（見込み）`;

/** 確定版が届かないまま、請求されなかったとみなした支出の名前。 */
export const EXPIRED_NAME = "楽天カード（請求なし）";

/** 本人がまだ名前を付けておらず、店名もわからない支出の名前。 */
export const PLACEHOLDER_NAMES = [PENDING_NAME, HOLD_NAME, UNNAMED_PAY_STORE];

/** PayPay の送金と受け取りの支出名で、相手の名前の前に付ける見出し。 */
export const PAYPAY_SENT = "PayPay送金";
export const PAYPAY_RECEIVED = "PayPay受け取り";

/** 通知に店名が見当たらない PayPay 払いの仮の名前。取引履歴の CSV が届くと店名に置き換わる。 */
export const PAYPAY_UNNAMED = "PayPay（店名待ち）";

/** 金額を読み取れなかった PayPay の通知を残す行の名前。 */
export const PAYPAY_UNREADABLE = "PayPayの通知（読み取れず）";

type MerchantRule = {
	/** 利用先にこのどれかが含まれていれば当たり。表記ゆれは foldKana で吸収する。 */
	keywords: string[];
	/** 家計簿に載せる支出名。 */
	name: string;
	/** 店名だけではカテゴリが決まらない店では省く。 */
	category?: ExpenseCategory;
};

export type Merchant = {
	name: string;
	/** 規則に当たらなければ undefined。支出名からの自動決定に任せる。 */
	category?: ExpenseCategory;
};

/**
 * カード明細の利用先から、読みやすい支出名とカテゴリを決める規則。
 * 上から順に見て最初に当たったものを使う。
 * 明細の利用先は途中で切れることがあるので、キーワードは短めにしておく。
 */
const MERCHANT_RULES: MerchantRule[] = [
	{ keywords: ["Suicaチャージ"], name: "モバスイ チャージ", category: "仕事勉強費" },
	{ keywords: ["投信積立"], name: "投資信託", category: "投資" },
	{ keywords: ["東邦ガス", "東京ガス", "大阪ガス"], name: "ガス代", category: "居住費" },
	{ keywords: ["電力"], name: "電気代", category: "居住費" },
	{ keywords: ["水道局", "水道料", "上下水道"], name: "水道代", category: "居住費" },
	{ keywords: ["ポヴォ", "povo"], name: "povo 通信", category: "居住費" },
	{ keywords: ["セブンーイレ", "セブンイレ"], name: "セブンイレブン", category: "日用・食費" },
	{ keywords: ["ローソン"], name: "ローソン", category: "日用・食費" },
	{ keywords: ["ファミリーマート"], name: "ファミリーマート", category: "日用・食費" },
	{ keywords: ["バロー"], name: "バロー", category: "日用・食費" },
	{ keywords: ["マックスバリュ"], name: "マックスバリュ", category: "日用・食費" },
	{ keywords: ["スギ薬局"], name: "スギ薬局", category: "日用・食費" },
	{ keywords: ["無印良品"], name: "無印良品", category: "日用・食費" },
	{ keywords: ["マクドナルド"], name: "マクドナルド", category: "日用・食費" },
	{ keywords: ["壱番屋"], name: "ココイチ", category: "日用・食費" },
	{ keywords: ["スターバックス"], name: "スタバ", category: "遊び費" },
	{ keywords: ["youtube"], name: "YoutubeMusic", category: "遊び費" },
	{ keywords: ["ディーエムエム"], name: "DMMTV", category: "遊び費" },
	{ keywords: ["TOHOシネマズ"], name: "TOHOシネマズ", category: "遊び費" },
	{ keywords: ["nintendo"], name: "Nintendo", category: "遊び費" },
	{ keywords: ["インフォリッチ", CHARGING_SPOT], name: CHARGING_SPOT, category: "遊び費" },
	{ keywords: ["anthropic", "claude"], name: "Claude", category: "仕事勉強費" },
	{ keywords: ["ゾゾタウン", "zozo"], name: "ZOZOTOWN", category: "生活費" },
	{ keywords: ["チケットピア", "チケットぴあ"], name: "チケットぴあ", category: "遊び費" },
	{ keywords: ["アマゾンプライム", "amazon prime"], name: "Amazonプライム", category: "遊び費" },
	{ keywords: ["amazon", "アマゾン"], name: "Amazon" },
	{ keywords: ["apple com bill", "apple.com/bill"], name: "Apple" },
	{ keywords: ["イオングループ"], name: "イオン" },
	{ keywords: ["ららぽーと"], name: "ららぽーと" },
	{ keywords: ["ヤマダウェブ", "ヤマダデンキ"], name: "ヤマダデンキ" },
	{ keywords: ["楽天ペイ加盟店"], name: UNNAMED_PAY_STORE },
];

/** 店名に含まれる言葉から決めるカテゴリ。支出名は明細の店名のまま使う。 */
const STORE_TYPES: { category: ExpenseCategory; keywords: string[] }[] = [
	{
		category: "日用・食費",
		keywords: [
			...["ドラッグ", "drug", "薬局", "ウエルシア", "ツルハ", "マツモトキヨシ", "ダイソー", "カインズ"],
			...["食堂", "洋食", "ラーメン", "弁当", "ベーカリー", "ミスタードーナツ", "オフィスグリコ"],
			...["ガスト", "サイゼリヤ", "すき家", "吉野家"],
		],
	},
	{
		category: "遊び費",
		keywords: ["パーキング", "カラオケ", "ラウンドワン", "シネマ", "カフェ", "コーヒー", "coffee", "ゴンチャ", "dmm"],
	},
	{ category: "旅行費", keywords: ["ホテル", "旅館", "航空"] },
];

/** 買うものが毎回違うので、前回のカテゴリを次に使えない店。 */
const MIXED_MERCHANTS = ["Amazon", "Apple", "イオン", "ららぽーと", "ヤマダデンキ"];

/** 前回のカテゴリを、同じ名前・同じ店の支出に使えない名前か。仮の名前も、店の手がかりにならない。 */
export function isUnlearnableName(name: string): boolean {
	return [EXPIRED_NAME, PAYPAY_UNNAMED, PAYPAY_UNREADABLE, ...PLACEHOLDER_NAMES, ...MIXED_MERCHANTS].includes(name);
}

export function resolveMerchant(raw: string): Merchant {
	const cleaned = cleanMerchantName(raw);
	const folded = foldKana(cleaned);
	const rule = MERCHANT_RULES.find(({ keywords }) => keywords.some((keyword) => folded.includes(foldKana(keyword))));

	if (rule) {
		return { name: rule.name, category: rule.category };
	}
	const type = STORE_TYPES.find(({ keywords }) => keywords.some((keyword) => folded.includes(foldKana(keyword))));
	return { name: cleaned, category: type?.category };
}

/** 明細の利用先を、同じ店どうしで一致する文字列にする。 */
export function merchantKey(raw: string): string {
	return foldKana(cleanMerchantName(raw));
}

/** 半角カナや決済代行の接頭辞を整えて、読める名前にする。 */
function cleanMerchantName(raw: string): string {
	const normalized = raw
		.normalize("NFKC")
		.replace(/\s+/g, " ")
		// カナの直後のハイフンは長音の代用（「ﾊﾞﾛ-」「セブン−イレ」）。
		.replace(/(?<=[ァ-ヶー])[-−‐]/g, "ー")
		.trim();

	// 接頭辞だけの明細で名前が空にならないよう、消えてしまう場合は元のまま返す。
	return normalized.replace(/^楽天SP ?/, "").replace(/^楽天ペイ(?!加盟店)/, "") || normalized;
}

const SMALL_KANA = "ァィゥェォッャュョヮ";
const LARGE_KANA = "アイウエオツヤユヨワ";

/** 半角カナの明細は「ﾏﾂｸｽﾊﾞﾘﾕ」のように小書き文字を使わないため、大きい文字に揃えて比べる。 */
function foldKana(value: string): string {
	return normalizeText(value).replace(/[ァィゥェォッャュョヮ]/g, (char) => LARGE_KANA[SMALL_KANA.indexOf(char)]);
}
