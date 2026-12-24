import { addDays, daysBetween, isValidDate, todayInJst } from "../lib/date";
import { EXPENSE_AMOUNT_MAX, EXPENSE_NAME_MAX_LENGTH } from "../types/expense";
import { createDescriber, type MailImportStore } from "./mail-import";

/** 何に使ったかを言わずに金額だけ伝えたときの支出名。 */
export const UNNAMED_CASH = "現金";

/** 備考に書く見出し。ひとことで登録した支出を表す。 */
const MEMO_LABEL = "ひとこと";

const WEEKDAYS = "日月火水木金土";

export type CashMemo = { date: string; name: string; amount: number };

/** 名前と金額を分けた1件か、まとめて書いたひとこと。 */
export type CashInput = { name: string; amount: number } | { text: string };

export class CashMemoError extends Error {}

/**
 * 「ラーメン1000円、昨日 床屋5000円」のような音声入力や1行メモを、現金の支出に分ける。
 * 日付の言葉は、次の日付の言葉が出てくるまで後ろの支出にも効く。
 * 一部だけ読めないときは、黙って落とさずに全体をエラーにする。
 */
export function parseCashMemo(text: string, today: string): CashMemo[] {
	const normalized = text
		.normalize("NFKC")
		.replace(/(\d),(?=\d{3}(?!\d))/g, "$1")
		.replace(/[¥￥]\s*(\d+)/g, "$1円");

	const memos: CashMemo[] = [];
	let date = today;
	for (const segment of normalized.split(/[、,。\n;]|(?<=円)/)) {
		const words = segment.trim();
		if (!words || /^(です|でした|と|払った|使った)$/.test(words)) {
			continue;
		}

		const amount = /(?<![\d.-])(?:(\d+)万)?(?:(\d+)千)?(\d+)?\s*(円)?$/.exec(words);
		const yen = amount ? Number(amount[1] ?? 0) * 10_000 + Number(amount[2] ?? 0) * 1_000 + Number(amount[3] ?? 0) : 0;
		if (!amount || yen <= 0 || yen > EXPENSE_AMOUNT_MAX) {
			throw new CashMemoError(`「${words}」の金額がわかりませんでした。`);
		}

		const described = extractDate(words.slice(0, amount.index), today);
		date = described.date ?? date;
		const name = described.rest
			.replace(/^(と|あと|それと|それから)\s*/, "")
			.replace(/\s*(で|に|が|は|を)$/, "")
			.trim();
		// 「ラーメン1000 パン500」のように区切りがないと、2件が1件になってしまう。
		if (/\d{3}/.test(name)) {
			throw new CashMemoError(`「${words}」の区切りがわかりませんでした。金額に「円」を付けてください。`);
		}
		memos.push({ date, name: (name || UNNAMED_CASH).slice(0, EXPENSE_NAME_MAX_LENGTH), amount: yen });
	}

	if (memos.length === 0) {
		throw new CashMemoError("登録する内容がありませんでした。");
	}
	return memos;
}

/** 名前と金額を別々に入力した1件。名前の先頭に「昨日」などの日付の言葉があれば、その日の支出にする。 */
export function toCashMemo(input: { name: string; amount: number }, today: string): CashMemo {
	const { date, rest } = extractDate(input.name.normalize("NFKC"), today);
	return {
		date: date ?? today,
		name: (rest || UNNAMED_CASH).slice(0, EXPENSE_NAME_MAX_LENGTH),
		amount: input.amount,
	};
}

/** 先頭にある日付の言葉を読み、残りの文字と分ける。読めない先の日付は、今日の支出にせずエラーにする。 */
function extractDate(text: string, today: string): { date: string | null; rest: string } {
	const words = text.trim();
	const cut = (matched: string) => words.slice(matched.length).replace(/^\s*(の|に|は)?\s*/, "");

	const relative = /^(今日|昨日|きのう|一昨日|おととい)/.exec(words)?.[1];
	if (relative) {
		const days = relative === "今日" ? 0 : relative === "昨日" || relative === "きのう" ? 1 : 2;
		return { date: addDays(today, -days), rest: cut(relative) };
	}

	// 「明日葉」は食べ物の名前なので、日付と読まない。
	const ahead = /^(明日(?!葉)|あした|明後日|あさって)/.exec(words)?.[1];
	if (ahead) {
		return { date: addDays(today, ahead === "明日" || ahead === "あした" ? 1 : 2), rest: cut(ahead) };
	}

	if (/^(来週|再来週|来月)/.test(words)) {
		throw new CashMemoError("先の日付は「12/31 そば」のように書いてください。");
	}

	const ago = /^(\d{1,2})(日|週間)前/.exec(words);
	if (ago) {
		return { date: addDays(today, -Number(ago[1]) * (ago[2] === "日" ? 1 : 7)), rest: cut(ago[0]) };
	}

	const todayIndex = new Date(`${today}T00:00:00Z`).getUTCDay();
	// 「日曜大工」のような名前を日付と読まないよう、「日曜」だけのときは後ろに区切りがあるものに限る。
	const weekday = /^(先週\s*の?\s*)?([日月火水木金土])曜(?:日|(?=[\s の]|$))/.exec(words);
	if (weekday) {
		const index = WEEKDAYS.indexOf(weekday[2]);
		// 先週は、月曜始まりで1つ前の週。
		const days = weekday[1] ? ((todayIndex + 6) % 7) + 7 - ((index + 6) % 7) : (todayIndex - index + 7) % 7;
		return { date: addDays(today, -days), rest: cut(weekday[0]) };
	}

	if (words.startsWith("先週")) {
		return { date: addDays(today, -7), rest: cut("先週") };
	}

	const monthDay = /^(\d{1,2})(?:月|\/)(\d{1,2})日?(?!\d)/.exec(words);
	if (monthDay) {
		const suffix = `${monthDay[1].padStart(2, "0")}-${monthDay[2].padStart(2, "0")}`;
		const year = Number(today.slice(0, 4));
		// 今日にいちばん近い年とみなす。「12/31」を12月に書けば今年、1月に書けば去年になる。
		const [date] = [year - 1, year, year + 1]
			.map((value) => `${value}-${suffix}`)
			.filter(isValidDate)
			.sort((a, b) => daysBetween(a, today) - daysBetween(b, today));
		if (!date) {
			throw new CashMemoError(`「${monthDay[0]}」は存在しない日付です。`);
		}
		return { date, rest: cut(monthDay[0]) };
	}

	return { date: null, rest: words };
}

/** 現金の支出を登録し、画面にそのまま出せる文で結果を返す。 */
export async function importCashMemo(
	store: Omit<MailImportStore, "updateExpensePage">,
	input: CashInput,
	now: Date = new Date(),
): Promise<{ created: number; skipped: number; message: string }> {
	const today = todayInJst(now);
	const memos = "text" in input ? parseCashMemo(input.text, today) : [toCashMemo(input, today)];
	const dates = memos.map((memo) => memo.date).sort();
	const recorded = await store.queryRecordedExpenses(dates[0], addDays(dates[dates.length - 1], 1));
	const describe = await createDescriber(store);

	const lines: string[] = [];
	let created = 0;
	for (const { date, name, amount } of memos) {
		const label = `${Number(date.slice(5, 7))}/${Number(date.slice(8))} ${name} ${amount.toLocaleString("ja-JP")}円`;
		// 通信が切れて送り直したときに増えないよう、同じ日の同じ内容は登録しない。
		const repeated = recorded.some(
			(expense) =>
				expense.date === date &&
				expense.name === name &&
				expense.amount === amount &&
				expense.note.startsWith(MEMO_LABEL),
		);
		if (repeated) {
			lines.push(`${label}（登録済み）`);
			continue;
		}

		const { category } = describe(name);
		await store.createExpensePage(
			{ name, category, amount, date, paymentMethod: "現金", note: MEMO_LABEL },
			await store.fetchSummaryIdByDate(new Date(`${date}T00:00:00Z`)),
		);
		created += 1;
		lines.push(`${label}（${category}）`);
	}

	return { created, skipped: memos.length - created, message: lines.join("\n") };
}
