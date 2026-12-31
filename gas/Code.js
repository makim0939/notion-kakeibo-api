/**
 * 決済メールを Notion Kakeibo API に送る Google Apps Script。
 * メールの読み取りだけを行い、解析と登録はすべて API 側に任せる。
 *
 * スクリプトプロパティに API_URL（例: https://<worker>）と API_KEY を設定して使う。
 */

const PAYMENT_QUERY =
	"({from:info@mail.rakuten-card.co.jp from:no-reply@mail.pay.rakuten.co.jp from:no-reply@pay.rakuten.co.jp from:order@mail.checkout.rakuten.co.jp} " +
	"{subject:カード利用のお知らせ subject:Suica入金 subject:楽天ペイお支払い完了 subject:注文受付})";

/** ネットの買い物の注文メール。品名と店の名前を取る。宣伝が混ざっても API が読み飛ばす。 */
const ORDER_QUERY =
	"({subject:注文 subject:購入 subject:買い上げ subject:明細 subject:receipt subject:order} " +
	"-subject:給与 -category:promotions -from:emagazine.rakuten.co.jp -from:rakuten-card.co.jp -from:rakuten-sec.co.jp)";

/** 楽天証券の月末のメール。投資の評価額の合計を取る。 */
const INVESTMENT_QUERY = "(from:service@rakuten-sec.co.jp subject:投信基準価額メール)";

const QUERY = `{${PAYMENT_QUERY} ${ORDER_QUERY} ${INVESTMENT_QUERY}}`;

/** 定期実行で見る期間。止まっていても、この日数以内なら自動で追いつく。 */
const LOOKBACK = "newer_than:14d";

/** 送信済みとして覚えておく件数。スクリプトプロパティの1項目9KBに収まる範囲にする。 */
const MAX_REMEMBERED = 400;

/** 1回の実行を打ち切る時間。Apps Script の上限（6分）に余裕を残す。 */
const TIME_BUDGET_MS = 4.5 * 60 * 1000;

/** 最初に1度だけ実行する。15分ごとの取り込みと、月初の入力の案内を登録する。 */
function setup() {
	for (const trigger of ScriptApp.getProjectTriggers()) {
		if (["importRecentMails", "remindMonthlyInput"].includes(trigger.getHandlerFunction())) {
			ScriptApp.deleteTrigger(trigger);
		}
	}
	for (const day of [1, 5]) {
		ScriptApp.newTrigger("remindMonthlyInput").timeBased().onMonthDay(day).atHour(8).create();
	}
	ScriptApp.newTrigger("importRecentMails").timeBased().everyMinutes(15).create();
	importRecentMails();
}

/** 15分ごとに実行される。 */
function importRecentMails() {
	importMails(LOOKBACK);
}

/** 過去分をまとめて取り込む。BACKFILL_FROM（例: 2026/11/01）以降が対象。途中で止まったら、もう一度実行すれば続きから進む。 */
function backfill() {
	const from = PropertiesService.getScriptProperties().getProperty("BACKFILL_FROM");
	if (!/^\d{4}\/\d{2}\/\d{2}$/.test(from || "")) {
		throw new Error("スクリプトプロパティ BACKFILL_FROM に 2026/11/01 の形で開始日を設定してください");
	}
	importMails(`after:${from}`);
}

function importMails(period) {
	const lock = LockService.getScriptLock();
	if (!lock.tryLock(1000)) {
		return;
	}

	try {
		const startedAt = Date.now();
		const properties = PropertiesService.getScriptProperties();
		const sent = JSON.parse(properties.getProperty("SENT_IDS") || "[]");
		const failures = [];

		// 古い順に送る。速報版が先、確定版が後になり、店名があとから埋まる。
		const ids = listMessageIds(`${QUERY} ${period}`).filter((id) => !sent.includes(id));
		for (const id of ids.reverse()) {
			if (Date.now() - startedAt > TIME_BUDGET_MS) {
				console.log("時間切れのため、残りは次の実行で取り込みます");
				break;
			}

			const { done, error } = send(readMail(id));
			if (error) {
				failures.push(`${id}: ${error}`);
			}
			if (!done) {
				continue;
			}

			sent.push(id);
			properties.setProperty("SENT_IDS", JSON.stringify(sent.slice(-MAX_REMEMBERED)));
			// 直前の登録が Notion の検索に反映されるのを待つ。
			Utilities.sleep(1500);
		}

		// 例外にすると、Apps Script が失敗を本人にメールで知らせてくれる。
		if (failures.length > 0) {
			throw new Error(`取り込めなかったメールがあります\n${failures.join("\n")}`);
		}
	} finally {
		lock.releaseLock();
	}
}

function listMessageIds(query) {
	const ids = [];
	let pageToken;
	do {
		const page = Gmail.Users.Messages.list("me", { q: query, maxResults: 100, pageToken });
		ids.push(...(page.messages || []).map((message) => message.id));
		pageToken = page.nextPageToken;
	} while (pageToken);
	return ids;
}

function readMail(id) {
	const { payload, internalDate } = Gmail.Users.Messages.get("me", id, { format: "full" });
	const header = (name) => (payload.headers.find((h) => h.name.toLowerCase() === name) || {}).value || "";
	return {
		id,
		from: header("from"),
		subject: header("subject"),
		receivedAt: new Date(Number(internalDate)).toISOString(),
		body: findBody(payload, "text/html") || findBody(payload, "text/plain"),
	};
}

function findBody(part, mimeType) {
	if (part.mimeType === mimeType && part.body && part.body.data) {
		const data = part.body.data;
		// 環境によって、デコード済みのバイト列か Base64 文字列のどちらかで返る。
		const bytes = typeof data === "string" ? Utilities.base64DecodeWebSafe(data) : data;
		return Utilities.newBlob(bytes).getDataAsString("UTF-8");
	}
	for (const child of part.parts || []) {
		const found = findBody(child, mimeType);
		if (found) {
			return found;
		}
	}
	return "";
}

/** 取り込めたら done。202 は、カードの利用が届くのを待っているという意味なので、次の実行でまた送る。 */
function send(mail) {
	const properties = PropertiesService.getScriptProperties();
	const response = UrlFetchApp.fetch(`${properties.getProperty("API_URL")}/imports/mail`, {
		method: "post",
		contentType: "application/json",
		headers: { "X-API-Key": properties.getProperty("API_KEY") },
		payload: JSON.stringify(mail),
		muteHttpExceptions: true,
	});
	const status = response.getResponseCode();
	return {
		done: status === 200,
		error: [200, 202].includes(status) ? null : `HTTP ${status} ${response.getContentText().slice(0, 200)}`,
	};
}
