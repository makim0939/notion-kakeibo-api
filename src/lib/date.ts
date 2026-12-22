/**
 * 日付ユーティリティ。
 * 家計簿の「今日」は利用者のいる JST 基準で判断する必要があるため、
 * Workers の UTC 時刻から JST に補正して扱う。
 */

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** JST における今日を YYYY-MM-DD で返す。 */
export function todayInJst(now: Date = new Date()): string {
	return new Date(now.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * YYYY-MM-DD 形式かつ実在する日付かを判定する。
 * 正規表現だけでは 2026-02-31 のような存在しない日付を通してしまうため、
 * Date に通した結果と突き合わせる。
 */
export function isValidDate(value: string): boolean {
	if (!DATE_PATTERN.test(value)) {
		return false;
	}

	const parsed = new Date(`${value}T00:00:00Z`);
	return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
/** JST における今月を YYYY-MM で返す。 */
export function currentMonthInJst(now: Date = new Date()): string {
	return todayInJst(now).slice(0, 7);
}

/**
 * YYYY-MM から Notion の日付フィルタに使う範囲を返す。
 * 終端は「翌月1日より前」とし、月末日を意識せずに範囲指定できるようにしている。
 */
export function monthRange(month: string): { start: string; endExclusive: string } {
	const year = Number(month.slice(0, 4));
	const monthNumber = Number(month.slice(5, 7));

	const nextYear = monthNumber === 12 ? year + 1 : year;
	const nextMonth = monthNumber === 12 ? 1 : monthNumber + 1;

	return {
		start: `${month}-01`,
		endExclusive: `${String(nextYear).padStart(4, "0")}-${String(nextMonth).padStart(2, "0")}-01`,
	};
}

/** JST の現在時刻を「YYYY-MM-DD HH:mm」で返す。ページ上の最終更新表示に使う。 */
export function nowInJst(now: Date = new Date()): string {
	const jst = new Date(now.getTime() + JST_OFFSET_MS).toISOString();
	return `${jst.slice(0, 10)} ${jst.slice(11, 16)}`;
}

/** YYYY-MM の1つ前の月を返す。 */
export function previousMonth(month: string): string {
	const year = Number(month.slice(0, 4));
	const monthNumber = Number(month.slice(5, 7));
	const prevYear = monthNumber === 1 ? year - 1 : year;
	const prevMonth = monthNumber === 1 ? 12 : monthNumber - 1;
	return `${String(prevYear).padStart(4, "0")}-${String(prevMonth).padStart(2, "0")}`;
}

/** YYYY-MM-DD に日数を足した日付を返す。 */
export function addDays(date: string, days: number): string {
	const parsed = new Date(`${date}T00:00:00Z`);
	parsed.setUTCDate(parsed.getUTCDate() + days);
	return parsed.toISOString().slice(0, 10);
}

/** 2つの YYYY-MM-DD の差を日数（絶対値）で返す。 */
export function daysBetween(a: string, b: string): number {
	return Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / (24 * 60 * 60 * 1000);
}
