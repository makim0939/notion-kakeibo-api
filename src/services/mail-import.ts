import { addDays, daysBetween } from "../lib/date";
import { normalizeText } from "../lib/text";
import type { CategoryHistoryRecord, ExpensePatch, ExpenseRequest, RecordedExpense } from "../types/expense";
import { AWAITING_MERCHANT, EXPENSE_NAME_MAX_LENGTH, UNCATEGORIZED } from "../types/expense";
import { buildCategoryIndex, decideCategory } from "./category";
import {
	CHARGING_SPOT,
	EXPIRED_NAME,
	HOLD_NAME,
	merchantKey,
	PENDING_NAME,
	PLACEHOLDER_NAMES,
	resolveMerchant,
	UNNAMED_PAY_STORE,
} from "./merchant";
import type { MailCharge, PaymentMailKind } from "./payment-mail";

/** 明細の出どころ。notification は楽天カードアプリの利用通知。 */
type ChargeSource = PaymentMailKind | "notification";

/** 照合キーの見出し。どの出どころと結びついた支出かを表す。 */
const KIND_LABEL: Record<ChargeSource, string> = {
	confirmed: "確定",
	flash: "速報",
	suica: "Suica",
	pay: "楽天ペイ",
	order: "注文",
	notification: "通知",
};

/** 同じ支払いとみなす日付のずれ。 */
const MATCH_DAYS = 1;

/**
 * 端数のある金額に限って許す日付のずれ。ネット注文は注文日と計上日が数日ずれるため。
 * 1,000円のような切りのよい金額は別の支払いと偶然一致しやすいので、広げない。
 */
const MATCH_DAYS_ODD_AMOUNT = 3;
const ROUND_AMOUNT_UNIT = 100;

/** 端数のある金額で、利用日のわかっている支出と確定版を結びつけるときのずれ。確定版は計上日が数日遅れることがある。 */
const MATCH_DAYS_TO_CONFIRMED = 7;

/**
 * チャージスポットが借りるときに仮押さえする金額。実際の料金は5〜6日後の確定版でわかる。
 * 2026年10〜12月に確定した1,980円の速報13件のうち、12件が仮押さえ、1件が本当の買い物だった。
 * 速報の時点では見分けられないので、よくある料金を見込みで入れ、確定版でどちらかに直す。
 */
const HOLD_AMOUNT = 1980;
const HOLD_ESTIMATE = 275;

/** 速報版だけが届いたまま、確定版がこの日数より先の利用分まで進んだら、請求されなかったとみなす。 */
const PENDING_EXPIRES_DAYS = 45;

export const CATEGORY_HISTORY_LIMIT = 300;

/** 取り込みに必要な Notion の操作。テストで差し替えられるように絞っている。 */
export type MailImportStore = {
	queryRecordedExpenses(from: string, toExclusive: string, name?: string): Promise<RecordedExpense[]>;
	fetchExpenseCategoryRecords(limit: number): Promise<CategoryHistoryRecord[]>;
	fetchSummaryIdByDate(date: Date): Promise<string | null>;
	createExpensePage(expense: ExpenseRequest, summaryPageId: string | null): Promise<{ id: string }>;
	updateExpensePage(pageId: string, patch: ExpensePatch): Promise<void>;
};

export type MailImportResult = {
	/** 新しく登録した件数。 */
	created: number;
	/** 登録済みの支出と同じ支払いだった件数。 */
	matched: number;
	/** 前回までに取り込み済みだった件数。 */
	skipped: number;
	/** 結びつく支出がまだ登録されていない件数。あとで同じメールを送り直す。 */
	waiting: number;
};

/**
 * メールまたは通知1件ぶんの明細を家計簿に反映する。
 *
 * 1回の支払いは、手入力・利用通知・Suica・速報版・確定版として何度も現れる。
 * 金額と日付が合う登録済みの支出があればそれに結びつけ、なければ新しく登録する。
 * どのメールの何件目かを照合キーに残すので、途中で失敗しても同じメールを送り直せばよい。
 */
export async function importPaymentMail(
	store: MailImportStore,
	mailId: string,
	mail: { kind: ChargeSource; charges: MailCharge[] },
): Promise<MailImportResult> {
	const { kind } = mail;
	const { charges } = mail;
	const result: MailImportResult = { created: 0, matched: 0, skipped: 0, waiting: 0 };
	if (charges.length === 0) {
		return result;
	}

	const dates = charges.map((charge) => charge.date).sort();
	const recorded = await store.queryRecordedExpenses(
		addDays(dates[0], -MATCH_DAYS_TO_CONFIRMED),
		addDays(dates[dates.length - 1], MATCH_DAYS_TO_CONFIRMED + 1),
	);

	const label = KIND_LABEL[kind];
	const pending: { charge: MailCharge; key: string }[] = [];
	const isHold = (charge: MailCharge) => charge.amount === HOLD_AMOUNT && (kind === "flash" || kind === "notification");
	let holdCount = 0;
	charges.forEach((charge, index) => {
		// 仮押さえは別に数える。以前は数えずに取り込んでいたので、混ぜると送り直したときに番号がずれる。
		holdCount += isHold(charge) ? 1 : 0;
		const key = `${label}:${mailId}#${isHold(charge) ? `仮${holdCount}` : index + 1 - holdCount}`;
		if (recorded.some((expense) => expense.note.split(/\s+/).includes(key))) {
			result.skipped += 1;
		} else {
			pending.push({ charge, key });
		}
	});
	if (pending.length === 0) {
		return result;
	}

	const describe = await createDescriber(store);
	const matches = matchCharges(pending, recorded, label);
	const summaryIds = new Map<string, string | null>();

	for (const { charge, key } of pending) {
		const held = isHold(charge);
		const { name, category, note } = held
			? { ...describe(CHARGING_SPOT), name: HOLD_NAME, note: "" }
			: describe(charge.merchant);
		const expense = matches.get(key);

		if (expense) {
			// 名前やカテゴリは、仮のままのときだけ埋める。本人が書いたものは変えない。
			const isPendingName =
				expense.name === PENDING_NAME || (expense.name === UNNAMED_PAY_STORE && charge.merchant !== null);
			const isPendingCategory =
				expense.category === AWAITING_MERCHANT || (isPendingName && expense.category === UNCATEGORIZED);
			await store.updateExpensePage(expense.pageId, {
				...(expense.name === HOLD_NAME && !held ? { name, category, amount: charge.amount } : {}),
				...(isPendingName && name !== PENDING_NAME ? { name } : {}),
				...(isPendingCategory
					? { category: isPendingName ? category : describe(charge.merchant, expense.name).category }
					: {}),
				note: [expense.note, keyLine(key, charge, note)].filter(Boolean).join("\n"),
			});
			result.matched += 1;
			continue;
		}

		// 注文は取り消されることがあり、請求日もずれる。カードの利用として届くまで登録しない。
		if (kind === "order") {
			result.waiting += 1;
			continue;
		}

		const month = charge.date.slice(0, 7);
		if (!summaryIds.has(month)) {
			summaryIds.set(month, await store.fetchSummaryIdByDate(new Date(`${charge.date}T00:00:00Z`)));
		}
		await store.createExpensePage(
			{
				name,
				category,
				amount: held ? HOLD_ESTIMATE : charge.amount,
				date: charge.date,
				paymentMethod: "カード",
				note: keyLine(key, charge, note),
			},
			summaryIds.get(month) ?? null,
		);
		result.created += 1;
	}

	return result;
}

/**
 * 手入力のカード払いを、先に自動で登録された「店名待ち」の支出に書き込む。
 * 通知は支払いの直後に届くので、あとから手入力すると同じ支払いが2件になってしまう。
 * 書き込む先がなければ null。
 */
export async function nameAwaitingExpense(
	store: Pick<MailImportStore, "queryRecordedExpenses" | "updateExpensePage">,
	{ name, category, amount, date }: { name: string; category: string; amount: number; date: string },
): Promise<string | null> {
	const awaiting = (await store.queryRecordedExpenses(date, addDays(date, 1))).find(
		(expense) => PLACEHOLDER_NAMES.includes(expense.name) && billedAmount(expense) === amount,
	);
	if (!awaiting) {
		return null;
	}
	await store.updateExpensePage(awaiting.pageId, { name, category, amount });
	return awaiting.pageId;
}

/**
 * 利用先から、支出名・カテゴリ・照合キーに残す文字を決める関数を作る。
 * ownName は本人が付けた名前。あれば、店名より先にカテゴリの手がかりにする。
 */
export async function createDescriber(store: Pick<MailImportStore, "fetchExpenseCategoryRecords">) {
	const categoryIndex = buildCategoryIndex(await store.fetchExpenseCategoryRecords(CATEGORY_HISTORY_LIMIT));

	return (merchant: string | null, ownName?: string) => {
		if (merchant === null) {
			return { name: PENDING_NAME, category: AWAITING_MERCHANT, note: "" };
		}
		const resolved = resolveMerchant(merchant);
		const name = (ownName ?? resolved.name).slice(0, EXPENSE_NAME_MAX_LENGTH);
		// 本人が付け直したカテゴリを最優先し、次に店の規則、最後にキーワードで決める。
		// 名前も直されていると名前では当たらないので、明細の店名でも探す。
		const category =
			categoryIndex.exactMatches.get(normalizeText(name)) ??
			categoryIndex.merchants.get(merchantKey(merchant)) ??
			resolved.category ??
			decideCategory(name, categoryIndex);
		return { name, category, note: ` ${merchant}` };
	};
}

/**
 * 確定版が届かないままの仮の支出を0円にする。仮押さえや取り消しで、請求されなかったもの。
 * 消さずに元の金額を照合キーに残すので、あとから見直せる。
 *
 * confirmedUntil は確定版に載っている最も新しい利用日。今日を基準にすると、
 * 過去分をまとめて取り込むときに、確定版を処理する前の速報まで期限切れになる。
 */
export async function expirePendingExpenses(store: MailImportStore, confirmedUntil: string): Promise<number> {
	const from = addDays(confirmedUntil, -PENDING_EXPIRES_DAYS * 2);
	const toExclusive = addDays(confirmedUntil, -PENDING_EXPIRES_DAYS);
	const stale = [
		...(await store.queryRecordedExpenses(from, toExclusive, PENDING_NAME)),
		...(await store.queryRecordedExpenses(from, toExclusive, HOLD_NAME)),
	];

	for (const expense of stale) {
		await store.updateExpensePage(expense.pageId, {
			name: EXPIRED_NAME,
			amount: 0,
			...(expense.category === AWAITING_MERCHANT ? { category: UNCATEGORIZED } : {}),
			note: `${expense.note}\n速報時の金額 ${billedAmount(expense)}円`,
		});
	}
	return stale.length;
}

/**
 * 照合キーの1行を作る。確定版が届くまでは請求額も残す。
 * 割り勘などで本人が金額を直しても、あとから届くメールを同じ支払いに結びつけられるようにするため。
 */
function keyLine(key: string, charge: MailCharge, note: string): string {
	return key.startsWith(`${KIND_LABEL.confirmed}:`) ? `${key}${note}` : `${key}${note} ${charge.amount}円`;
}

/** カードに請求された金額。照合キーに残っていればそれを、なければ支出の金額を使う。 */
export function billedAmount(expense: RecordedExpense): number {
	const billed = /^(?:速報|通知|Suica|楽天ペイ):.* (-?\d+)円$/m.exec(expense.note)?.[1];
	if (billed !== undefined) {
		return Number(billed);
	}
	return expense.name === HOLD_NAME ? HOLD_AMOUNT : expense.amount;
}

/**
 * 明細と登録済みの支出を1対1で結びつける。
 * 同じ金額が並ぶとき（Suica のチャージなど）に取り違えないよう、日付の近い組から確定させる。
 * 仮押さえの行を1,980円の買い物が先に取らないよう、チャージスポットの明細はさらに先に見る。
 */
function matchCharges(
	pending: { charge: MailCharge; key: string }[],
	recorded: RecordedExpense[],
	label: string,
): Map<string, RecordedExpense> {
	const pairs = pending.flatMap(({ charge, key }) => {
		const isSpot = charge.merchant !== null && resolveMerchant(charge.merchant).name === CHARGING_SPOT;
		// 仮押さえと実際の料金は、金額では比べられない。
		const isSpotPair = (expense: RecordedExpense) =>
			(isSpot && expense.name === HOLD_NAME) ||
			(charge.merchant === null && charge.amount === HOLD_AMOUNT && expense.name === CHARGING_SPOT);
		const isSamePayment = (expense: RecordedExpense) => isSpotPair(expense) || charge.amount === billedAmount(expense);
		const allowedFor = (expense: RecordedExpense) => {
			// 通知は利用した日時が載っていて直後に届くので、同じ日の支出だけを見る。
			if (label === KIND_LABEL.notification) {
				return 0;
			}
			if (charge.amount % ROUND_AMOUNT_UNIT === 0 || isSpotPair(expense)) {
				return MATCH_DAYS;
			}
			const usedOnRecordedDate = [KIND_LABEL.flash, KIND_LABEL.notification, KIND_LABEL.pay].some((known) =>
				expense.note.includes(`${known}:`),
			);
			return label === KIND_LABEL.confirmed && usedOnRecordedDate ? MATCH_DAYS_TO_CONFIRMED : MATCH_DAYS_ODD_AMOUNT;
		};
		return recorded
			.filter(
				(expense) =>
					isSamePayment(expense) &&
					expense.paymentMethod !== "現金" &&
					expense.paymentMethod !== "PayPay" &&
					// 同じ種類のメールと結びついた支出は、別の支払い。
					!expense.note.includes(`${label}:`) &&
					daysBetween(expense.date, charge.date) <= allowedFor(expense),
			)
			.map((expense) => ({ key, expense, isSpot, distance: daysBetween(expense.date, charge.date) }));
	});

	const matches = new Map<string, RecordedExpense>();
	const used = new Set<string>();
	for (const { key, expense } of pairs.sort((a, b) => Number(b.isSpot) - Number(a.isSpot) || a.distance - b.distance)) {
		if (!matches.has(key) && !used.has(expense.pageId)) {
			matches.set(key, expense);
			used.add(expense.pageId);
		}
	}
	return matches;
}
