import { addDays, daysBetween, todayInJst } from "../lib/date";
import type { RecordedExpense } from "../types/expense";
import { AWAITING_MERCHANT, UNCATEGORIZED } from "../types/expense";
import { billedAmount, createDescriber, type MailImportStore } from "./mail-import";
import { CHARGING_SPOT, HOLD_NAME, PLACEHOLDER_NAMES, resolveMerchant } from "./merchant";
import { type PaymentMail, toLines } from "./payment-mail";

/** 照合キーの見出し。品名を入れた注文メールを表す。 */
const ITEM_LABEL = "品名";

const ORDER_SUBJECT = /注文|購入|買い?上げ|明細|receipt|order/i;
/** 発送の知らせや宣伝。同じ注文の受付メールが別に届くので読まない。 */
const OTHER_SUBJECT = /発送(?:し|いた|完了|の?お知らせ)|出荷|配達|キャンセル|クーポン|ポイント|キャンペーン|セール/;
/** 品名の下に並ぶ、選択肢（「…に同意:はい」）・注意書き・金額の行。 */
const NOT_ITEM_NAME = /^\d{1,2}\.|^[※・]|^[^:]{1,12}:|:[^:】)]{1,15}$|^[\d,]+円/;

const PRICE = "(?:[¥￥] ?([\\d,]+)|([\\d,]+) ?[（(]?円)";
const TOTAL_LABEL =
	/支払い?(?:合計)?金額|請求(?:金額|額)|合計金額|金額合計|注文合計|総合計|^(?:合計|total)(?![^\s:：¥￥])/i;
/** 商品ごとの合計や、送料を含まない小計。請求額ではない。 */
const NOT_TOTAL = /商品(?:金額)?合計|小計|送料|合計 ?\d+ ?点|subtotal/i;

/** 店の名前。差出人の表示名では店がわかりにくいものだけを書く。 */
const SITES: [domain: string, name: string][] = [
	["amazon.co.jp", "Amazon"],
	["rakuten.co.jp", "楽天市場"],
	["yodobashi.com", "ヨドバシ"],
	["yamada-denki.jp", "ヤマダウェブコム"],
	["zozo.jp", "ZOZOTOWN"],
	["nintendo.com", "Nintendo"],
	["pia.co.jp", "チケットぴあ"],
	["mdj.jp", "マクドナルド"],
];

const ITEM_NAME_LENGTH = 30;

/** 請求は出荷のときのことがあるので、注文より後ろを長めに見る。切りのよい金額は偶然一致しやすいので広げない。 */
const DAYS_BEFORE = 1;
const DAYS_AFTER = 7;
const DAYS_AFTER_ROUND_AMOUNT = 1;

export type OrderMail = {
	site: string;
	/** 注文したと書かれた合計。値引き前後など、複数書かれていることがある。 */
	totals: number[];
	items: { name: string; price: number | null }[];
};

/** ネットの買い物の注文メールから、店・合計・品名を読む。どの店の書式も決め打ちせず、読み取れなければ null。 */
export function parseOrderMail(mail: Pick<PaymentMail, "from" | "subject" | "body">): OrderMail | null {
	if (!ORDER_SUBJECT.test(mail.subject) || OTHER_SUBJECT.test(mail.subject)) {
		return null;
	}
	const lines = toLines(mail.body).map((line) => line.normalize("NFKC"));
	const totals = findTotals(lines);
	const items = findItems(lines);
	if (totals.length === 0 || items.length === 0) {
		return null;
	}
	return { site: findSite(mail), totals, items };
}

function priceIn(text: string | undefined): number | null {
	const [, yen, suffixed] = new RegExp(PRICE).exec(text ?? "") ?? [];
	return Number((yen ?? suffixed ?? "").replaceAll(",", "")) || null;
}

function findTotals(lines: string[]): number[] {
	const totals = lines.flatMap((line, index) => {
		const label = TOTAL_LABEL.exec(line);
		if (!label || NOT_TOTAL.test(line)) {
			return [];
		}
		const rest = line.slice(label.index + label[0].length);
		// 金額が見出しの次の行に分かれている書式もある。
		const price = priceIn(rest) ?? (/\d/.test(rest) ? null : priceIn(lines[index + 1]));
		return price === null ? [] : [price];
	});
	return [...new Set(totals)];
}

function findItems(lines: string[]): OrderMail["items"] {
	const near = (index: number, count: number) => {
		for (const line of lines.slice(index, index + count)) {
			const price = priceIn(line);
			if (price !== null) return price;
		}
		return null;
	};
	const finders: ((line: string, index: number) => { name: string; price: number | null } | null)[] = [
		// 「商品名：〇〇」
		(line, index) => {
			const label = /^[○・■●【\s]*(?:商品名|ご?購入商品|公演名|品名)】?\s*[:：]\s*(.*)$/.exec(line);
			return label ? { name: label[1] || (lines[index + 1] ?? ""), price: null } : null;
		},
		// 「・「〇〇」」の次の数行に、商品ごとの合計
		(line, index) => {
			const quoted = /^・ ?「(.+)」$/.exec(line);
			return quoted ? { name: quoted[1], price: near(index + 1, 3) } : null;
		},
		// 「1.〇〇」の次の行に価格
		(line, index) => {
			const numbered = /^\d{1,2}\. ?(\D.*)$/.exec(line);
			const price = /^価格/.test(lines[index + 1] ?? "") ? priceIn(lines[index + 1]) : null;
			return numbered && price !== null ? { name: numbered[1], price } : null;
		},
		// 「〇〇 × 1」
		(line, index) => {
			const counted = /^([^¥\d].*?) ?[×x] ?\d+$/.exec(line);
			return counted ? { name: counted[1], price: near(index + 1, 3) } : null;
		},
		// 数量・品目・価格の表
		(line, index) =>
			/^\d{1,2}$/.test(lines[index - 1] ?? "") && /^¥/.test(lines[index + 1] ?? "") && !/^[¥\d]/.test(line)
				? { name: line, price: priceIn(lines[index + 1]) }
				: null,
		// 〇〇 の次の行に「数量: 1」か「¥3,319 税込 / 数量:1」
		(line, index) =>
			/^(?:¥[\d,]+ ?(?:税込)?.{0,4})?数量 ?:/.test(lines[index + 1] ?? "") && !/^[¥\d]/.test(line)
				? { name: line, price: near(index + 1, 2) }
				: null,
		// 「10,000円 x 1個」の前の行。間に、選択肢や注意書きが並ぶことがある
		(line, index) => {
			if (!/^[\d,]+円 ?x ?\d+個/.test(line)) return null;
			const before = lines.slice(Math.max(0, index - 25), index).reverse();
			const name = before.find((text) => text.length > 3 && !NOT_ITEM_NAME.test(text));
			return name ? { name: name.replace(/ ?\([\w-]{3,}\)$/, ""), price: priceIn(line) } : null;
		},
	];
	for (const find of finders) {
		const items = lines.map(find).filter((item) => item !== null && item.name.trim() !== "");
		if (items.length > 0) {
			return items as OrderMail["items"];
		}
	}
	return [];
}

function findSite({ from, subject }: Pick<PaymentMail, "from" | "subject">): string {
	const [, display = "", address = from] = /^\s*"?([^"<]*?)"?\s*<([^>]+)>/.exec(from) ?? [];
	const domain = address.split("@")[1]?.toLowerCase() ?? "";
	const known = SITES.find(([suffix]) => domain === suffix || domain.endsWith(`.${suffix}`));
	if (known) {
		return known[1];
	}
	// 店を開くサービスから届くメールは、件名の先頭に店名がある。
	const shop = /^[[［]([^\]］]{1,30})[\]］]/.exec(subject)?.[1];
	return (shop ?? (display || domain)).normalize("NFKC").trim();
}

function titleOf(items: OrderMail["items"], site: string): string {
	const [first] = items;
	const name = first.name
		.replace(/ ?[（(]? ?[¥￥][\d,]+.*$|※.*$/, "")
		// 「\総合1位/ 品名」のような宣伝の文句
		.replace(/\\\S*\s+/g, "")
		.replace(/^(?:【(?!ふるさと納税)[^】]*】\s*)+(?=\S)/, "")
		.trim();
	const short = name.length > ITEM_NAME_LENGTH ? `${name.slice(0, ITEM_NAME_LENGTH)}…` : name;
	return `${short}${items.length > 1 ? ` ほか${items.length - 1}点` : ""}（${site}）`;
}

export type OrderImportResult = { status: "named" | "waiting" };

/**
 * 注文メールの品名を、同じ金額の支出に書き込む。支出は作らない。
 * 本人が付けた名前は変えず、自動で付いた名前だけを置き換える。
 */
export async function importOrderMail(
	store: MailImportStore,
	mailId: string,
	order: OrderMail,
	receivedAt: Date,
): Promise<OrderImportResult> {
	const date = todayInJst(receivedAt);
	const recorded = await store.queryRecordedExpenses(addDays(date, -DAYS_BEFORE), addDays(date, DAYS_AFTER + 1));
	const isDone = (expense: RecordedExpense) => expense.note.includes(`${ITEM_LABEL}:`);
	if (recorded.some((expense) => expense.note.includes(`${ITEM_LABEL}:${mailId} `))) {
		return { status: "named" };
	}

	const find = (amount: number | null) => {
		const daysAfter = (amount ?? 0) % 100 === 0 ? DAYS_AFTER_ROUND_AMOUNT : DAYS_AFTER;
		return recorded
			.filter(
				(expense) =>
					expense.paymentMethod === "カード" &&
					billedAmount(expense) === amount &&
					expense.date <= addDays(date, daysAfter),
			)
			.sort((a, b) => daysBetween(a.date, date) - daysBetween(b.date, date));
	};
	const describe = await createDescriber(store);
	const write = async (expense: RecordedExpense, items: OrderMail["items"]) => {
		const name = titleOf(items, order.site);
		// 店名から決まったカテゴリは変えない。決まらなければ、確定版の店名で決まるように「確認中」のまま残す。
		const category = describe(name).category;
		const isOpen = expense.category === AWAITING_MERCHANT || expense.category === UNCATEGORIZED;
		await store.updateExpensePage(expense.pageId, {
			name,
			...(isOpen && category !== UNCATEGORIZED ? { category } : {}),
			note: `${expense.note}\n${ITEM_LABEL}:${mailId} ${items.map((item) => item.name).join(" / ")}`.slice(0, 1900),
		});
	};

	const whole = order.totals.flatMap(find);
	const target = whole.find((expense) => !isDone(expense) && isAutoNamed(expense));
	if (target) {
		await write(target, order.items);
		return { status: "named" };
	}
	// 出荷の知らせなど同じ注文の別のメールと、本人が名前を付けた支出。
	if (whole.length > 0) {
		return { status: "named" };
	}

	// 商品ごとに分けて請求されることがある。
	const byItem = order.items.map((item) => ({
		item,
		expense: find(item.price).find((expense) => !isDone(expense) && isAutoNamed(expense)),
	}));
	const targets = new Set(byItem.map(({ expense }) => expense?.pageId));
	if (order.items.length < 2 || targets.has(undefined) || targets.size < byItem.length) {
		return { status: "waiting" };
	}
	for (const { item, expense } of byItem) {
		if (expense) await write(expense, [item]);
	}
	return { status: "named" };
}

/** 店名待ちか、明細の店名から自動で付いた名前のままか。 */
function isAutoNamed({ name, note }: RecordedExpense): boolean {
	if (name === HOLD_NAME || name === CHARGING_SPOT || note.includes("Suica:")) {
		return false;
	}
	const merchants = [...note.matchAll(/^(?:確定|楽天ペイ|注文):\S+ (.+?)(?: -?\d+円)?$/gm)].map(
		([, merchant]) => merchant,
	);
	return PLACEHOLDER_NAMES.includes(name) || merchants.some((merchant) => resolveMerchant(merchant).name === name);
}
