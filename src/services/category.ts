import { normalizeText, tokenize } from "../lib/text";
import type { CategoryHistoryRecord, ExpenseCategory } from "../types/expense";
import { AWAITING_MERCHANT, UNCATEGORIZED } from "../types/expense";
import { isUnlearnableName, merchantKey, PAYPAY_RECEIVED, PAYPAY_SENT, resolveMerchant } from "./merchant";

/**
 * 静的キーワード。過去履歴が少ないうちの初期値であり、
 * 履歴から学習したキーワードよりも優先度を高く扱う。
 */
const STATIC_CATEGORY_KEYWORDS: Record<ExpenseCategory, string[]> = {
	"日用・食費": [
		...[
			"ご飯",
			"ごはん",
			"ごぱん",
			"ゴパン",
			"パン",
			"ランチ",
			"弁当",
			"ラーメン",
			"おやつ",
			"お菓子",
			"お茶",
			"飲み物",
		],
		...["食材", "スーパー", "コンビニ", "ミスド", "日用", "掃除", "洗剤"],
	],
	居住費: ["家賃", "電気", "電気代", "ガス", "ガス代", "水道", "水道代", "通信"],
	生活費: ["服", "洋服", "くつした", "美容院", "床屋", "とこや", "化粧", "ヘア", "雑貨"],
	遊び費: ["映画", "スタバ", "外食", "飲み会", "お酒", "カラオケ", "駐車場", "ゲーム", "ライブ"],
	仕事勉強費: ["通勤", "Suica", "モバスイ", "Udemy", "講座", "Claude"],
	旅行費: [],
	特別費: ["病院"],
	投資: ["投資信託", "積立"],
};

/** 語として書かれたときだけ使う静的キーワード。「ガスト」「服部」「水道橋」「ジャパン」に当てないため。 */
const WORD_ONLY_KEYWORDS = new Set(["服", "ガス", "電気", "水道", "パン"]);

/** 旅行中の食事や買い物は、何に使っても旅行費にする。ほかの言葉より先に見る。 */
const TRAVEL = { keyword: "旅行", category: "旅行費" } as const;

/** 相手や対象が違えば用途も違うので、語としては覚えないもの。 */
const UNLEARNABLE_WORDS = new Set([PAYPAY_SENT, PAYPAY_RECEIVED, "チャージ"].map(normalizeText));

/** 語ごとに学ぶとき、いちばん多いカテゴリがこの割合に満たなければ手がかりにしない。 */
const LEARNED_KEYWORD_SHARE = 2 / 3;

/**
 * 履歴から学習するキーワードの最小長。
 * 1文字だと無関係な支出名にも当たってしまうため足切りする。
 */
const MIN_LEARNED_KEYWORD_LENGTH = 2;

/**
 * 履歴から学習したキーワードを、語の途中でも当てる最小長。
 * 「パン」が「損害保険ジャパン」に当たるのを防ぐため、これより短いものは語として一致したときだけ使う。
 */
const MIN_PARTIAL_KEYWORD_LENGTH = 3;

/** 照合キーのうち、店名が続くもの（「確定:<メールID>#1 店名」など）。 */
const MERCHANT_IN_NOTE = /^(?:確定|PayPay|PayPay通知):\S+ (.+)$/gm;

type KeywordEntry = {
	/** 正規化済みキーワード。 */
	keyword: string;
	category: string;
	/** 静的キーワードなら true。 */
	curated: boolean;
	/** 同点時の決定性を保つための登録順。 */
	order: number;
};

export type CategoryIndex = {
	/** 正規化した支出名 -> 最も多く使われたカテゴリ。 */
	exactMatches: Map<string, string>;
	/** 明細の店名 -> カテゴリ。その店の支出がすべて同じカテゴリのときだけ持つ。 */
	merchants: Map<string, string>;
	keywords: KeywordEntry[];
};

type CategoryScore = {
	category: string;
	longestKeyword: number;
	hits: number;
	curated: boolean;
	order: number;
};

/**
 * 静的キーワードと過去履歴からカテゴリ判定用のインデックスを組み立てる。
 * 履歴の支出名は丸ごとに加えて語単位でも登録するので、
 * 「スタバ ラテ」の履歴から「スタバ」だけでも当たるようになる。
 */
export function buildCategoryIndex(historyRecords: CategoryHistoryRecord[] = []): CategoryIndex {
	const keywords: KeywordEntry[] = [];
	const addKeyword = (keyword: string, category: string, curated: boolean) => {
		keywords.push({ keyword, category, curated, order: keywords.length });
	};
	for (const [category, categoryKeywords] of Object.entries(STATIC_CATEGORY_KEYWORDS)) {
		for (const keyword of categoryKeywords) {
			addKeyword(normalizeText(keyword), category, true);
		}
	}

	// 同じ名前や語が別のカテゴリで登録されていることがあるので、数えてから多数決する。
	const names = new Map<string, Map<string, number>>();
	const words = new Map<string, Map<string, number>>();
	const merchantCategories = new Map<string, Set<string>>();
	const count = (counts: Map<string, Map<string, number>>, key: string, category: string) => {
		const categories = counts.get(key) ?? new Map<string, number>();
		counts.set(key, categories.set(category, (categories.get(category) ?? 0) + 1));
	};

	for (const { 名前: name, カテゴリ: category, 照合キー: note } of historyRecords) {
		if (!category || category === UNCATEGORIZED || category === AWAITING_MERCHANT) {
			continue;
		}
		// 名前では学べない支出でも、本人が分類していれば明細の店名は手がかりになる。
		for (const merchant of merchantsInNote(note ?? "")) {
			merchantCategories.set(merchant, (merchantCategories.get(merchant) ?? new Set()).add(category));
		}

		const normalizedName = normalizeText(name ?? "");
		if (!normalizedName || isUnlearnableName(name)) {
			continue;
		}
		count(names, normalizedName, category);
		for (const word of new Set([normalizedName, ...tokenize(name)])) {
			if (word.length >= MIN_LEARNED_KEYWORD_LENGTH && !UNLEARNABLE_WORDS.has(word)) {
				count(words, word, category);
			}
		}
	}

	const exactMatches = new Map([...names].map(([name, counts]) => [name, majority(counts).category]));
	for (const [word, counts] of words) {
		const { category, share } = majority(counts);
		if (share >= LEARNED_KEYWORD_SHARE) {
			addKeyword(word, category, false);
		}
	}

	const merchants = new Map<string, string>();
	for (const [merchant, categories] of merchantCategories) {
		if (categories.size === 1) {
			merchants.set(merchant, [...categories][0]);
		}
	}

	return { exactMatches, merchants, keywords };
}

/** いちばん多いカテゴリと、その割合。同数なら先に数えたもの（新しい支出のほう）を選ぶ。 */
function majority(counts: Map<string, number>): { category: string; share: number } {
	const total = [...counts.values()].reduce((sum, value) => sum + value, 0);
	const [category, top] = [...counts].reduce((best, entry) => (entry[1] > best[1] ? entry : best));
	return { category, share: top / total };
}

/** 照合キーに残っている明細の店名。買うものが毎回違う店は、カテゴリの手がかりにならないので除く。 */
function merchantsInNote(note: string): string[] {
	return [...note.matchAll(MERCHANT_IN_NOTE)]
		.map(([, merchant]) => merchant)
		.filter((merchant) => !isUnlearnableName(resolveMerchant(merchant).name))
		.map(merchantKey);
}

/**
 * 登録済みの未分類の支出に、本人があとから付けたカテゴリを当てはめる。
 * 同じ名前か同じ店の支出が分類されているときだけ返し、キーワードによる推測はしない。
 */
export function learnedCategory(expense: { name: string; note: string }, index: CategoryIndex): string | undefined {
	if (isUnlearnableName(expense.name)) {
		return undefined;
	}
	const byMerchant = merchantsInNote(expense.note).map((merchant) => index.merchants.get(merchant));
	return index.exactMatches.get(normalizeText(expense.name)) ?? byMerchant.find((category) => category !== undefined);
}

/**
 * 支出名からカテゴリを決定する。
 *
 * 1. 過去に同じ支出名で登録していれば、そのカテゴリを採用する。
 * 2. 「旅行」が入っていれば旅行費にする。
 * 3. 部分一致したキーワードのうち最も長い（＝具体的な）ものを採用する。
 *    長さが同じ場合は一致数、静的キーワード優先、登録順の順で決める。
 * 4. 店の規則（merchant.ts）で決める。
 * 5. どれにも当たらなければ「未分類」。
 */
export function decideCategory(text: string, index: CategoryIndex): string {
	const normalized = normalizeText(text);
	if (!normalized) {
		return UNCATEGORIZED;
	}

	const exact = index.exactMatches.get(normalized);
	if (exact) {
		return exact;
	}

	if (normalized.includes(TRAVEL.keyword)) {
		return TRAVEL.category;
	}

	const words = new Set(tokenize(text));
	const scores = new Map<string, CategoryScore>();

	for (const entry of index.keywords) {
		const partial = entry.curated
			? !WORD_ONLY_KEYWORDS.has(entry.keyword)
			: entry.keyword.length >= MIN_PARTIAL_KEYWORD_LENGTH;
		if (partial ? !normalized.includes(entry.keyword) : !words.has(entry.keyword)) {
			continue;
		}

		const current = scores.get(entry.category);
		if (!current) {
			scores.set(entry.category, {
				category: entry.category,
				longestKeyword: entry.keyword.length,
				hits: 1,
				curated: entry.curated,
				order: entry.order,
			});
			continue;
		}

		current.hits += 1;
		if (entry.keyword.length > current.longestKeyword) {
			current.longestKeyword = entry.keyword.length;
			current.curated = entry.curated;
			current.order = entry.order;
		} else if (entry.keyword.length === current.longestKeyword) {
			current.curated = current.curated || entry.curated;
		}
	}

	let best: CategoryScore | undefined;
	for (const score of scores.values()) {
		if (!best || isBetterScore(score, best)) {
			best = score;
		}
	}

	return best?.category ?? resolveMerchant(text).category ?? UNCATEGORIZED;
}

function isBetterScore(candidate: CategoryScore, current: CategoryScore): boolean {
	if (candidate.longestKeyword !== current.longestKeyword) {
		return candidate.longestKeyword > current.longestKeyword;
	}
	if (candidate.hits !== current.hits) {
		return candidate.hits > current.hits;
	}
	if (candidate.curated !== current.curated) {
		return candidate.curated;
	}
	return candidate.order < current.order;
}
