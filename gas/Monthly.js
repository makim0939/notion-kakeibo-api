/**
 * 給料・賞与・貯金・投資を月に1回まとめて入力する画面と、その案内メール。
 * 画面は本人の Google アカウントでしか開けない（appsscript.json の webapp.access）。
 *
 * スクリプトプロパティの WEB_APP_URL に、ウェブアプリの URL を設定して使う。
 */

/** 入力画面を返す。 */
function doGet() {
	return HtmlService.createHtmlOutputFromFile("monthly")
		.setTitle("今月の家計簿")
		.addMetaTag("viewport", "width=device-width, initial-scale=1");
}

/** 画面から呼ばれる。直近の月の入力状況を返す。 */
function loadMonths() {
	return callMonthlyApi("get").months;
}

/** 画面から呼ばれる。1ヶ月ぶんを保存する。 */
function saveMonth(input) {
	callMonthlyApi("post", input);
}

/** 毎月1日と5日に実行される。前月までに入力の済んでいない月があれば、画面のリンクをメールで送る。 */
function remindMonthlyInput() {
	const thisMonth = Utilities.formatDate(new Date(), "Asia/Tokyo", "yyyy-MM");
	const unfinished = loadMonths()
		.filter(({ month }) => month < thisMonth)
		.filter(({ salary, savings, investment }) => [salary, savings, investment].some((value) => value === null))
		.map(({ month }) => `${Number(month.slice(5))}月`)
		.reverse();
	if (unfinished.length === 0) {
		return;
	}
	// 画面は古い月から順に開くので、同じ順に並べる。
	const months = unfinished.join("と");

	const url = PropertiesService.getScriptProperties().getProperty("WEB_APP_URL");
	MailApp.sendEmail(
		Gmail.Users.getProfile("me").emailAddress,
		`【家計簿】${months}の給料・貯金・投資を入力`,
		`次の画面で、${months}の金額を入力してください。\n${url}`,
	);
}

function callMonthlyApi(method, payload) {
	const properties = PropertiesService.getScriptProperties();
	const response = UrlFetchApp.fetch(`${properties.getProperty("API_URL")}/monthly`, {
		method,
		contentType: "application/json",
		headers: { "X-API-Key": properties.getProperty("API_KEY") },
		...(payload ? { payload: JSON.stringify(payload) } : {}),
		muteHttpExceptions: true,
	});

	let body;
	try {
		body = JSON.parse(response.getContentText());
	} catch {
		throw new Error(`家計簿APIに接続できませんでした（HTTP ${response.getResponseCode()}）`);
	}
	if (!body.success) {
		throw new Error(body.notionCode ? `${body.message}（${body.notionCode}）` : body.message);
	}
	return body;
}
