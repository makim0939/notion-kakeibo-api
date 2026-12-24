# notion-kakeibo-api

**完全自分用サービス。** \
iPhoneショートカットから手間なくに支出を記録。Notionで家計簿管理。

## 家計簿管理フロー

楽天カード・楽天ペイ・Suicaチャージは、[決済メールから自動で登録](docs/決済メールの自動取り込み.md)する。操作は不要。
給料・貯金・投資は、[月に1回の入力画面](docs/月次の入力画面.md)でまとめて入れる。
現金は名前と金額だけを入れ、PayPay は取引履歴のファイルを共有する（[現金とPayPayの記録](docs/現金とPayPayの記録.md)）。
1件ずつ画面から記録するときは、次の手順を使う。

支出の記録に必要な作業は2つだけ。
- iPhoneでタッチ決済。または、決済完了画面で背面タップ。
- 支出名を入力

あとは、金額取得、Notion家計簿に登録、月次サマリ更新まで自動でやってくれます。

```mermaid
graph TD;

subgraph client[クライアント:iPhoneショートカット]
  runShortcutTap[背面タップでショートカット起動] 
  runShortcutNfc[タッチ決済でショートカット起動]
  getAmountByCapture[スクショOCRで金額取得]
  getAmountByTransaction[決済情報から金額取得]
  enterInfo[手動：支出名入力] 
end

subgraph server[サーバ:⭐️Notion Kakeibo API⭐️]
  newExpense[支出登録\nバリデーション、カテゴリ自動決定]
  updateSummary[月次サマリ更新]
end

subgraph notion[クライアント:Notion]
  ExpenseDB[支出DB]
  KakeiboDB[家計簿DB]
end

runShortcutTap --> getAmountByCapture
runShortcutNfc　--> getAmountByTransaction
getAmountByCapture--> enterInfo
getAmountByTransaction --> enterInfo
enterInfo --> newExpense
newExpense --> ExpenseDB
updateSummary -- 毎時トリガー --> KakeiboDB

```

## エンドポイント

| メソッド | パス | 内容 | 認証 |
| --- | --- | --- | --- |
| `GET` | `/` | 死活確認。`OK` を返すだけ | 不要 |
| `GET` | `/health` | 疎通確認 | 不要 |
| `GET` | `/categories` | 登録できるカテゴリと支払い方法の一覧 | 必要 |
| `POST` | `/expenses` | 支出を1件登録する | 必要 |
| `POST` | `/imports/mail` | 決済メールを1通受け取り、明細を登録する | 必要 |
| `POST` | `/imports/notification` | 楽天カードアプリの通知を受け取り、利用の直後に仮登録する | 必要 |
| `POST` | `/imports/cash` | 名前と金額だけで、現金の支出を登録する | 必要 |
| `POST` | `/imports/paypay` | PayPay の取引履歴 CSV を受け取り、支払いを登録する | 必要 |
| `GET` | `/monthly` | 直近3ヶ月の給料・賞与・貯金・投資を返す | 必要 |
| `POST` | `/monthly` | 1ヶ月ぶんの給料・賞与・貯金・投資を書き込む | 必要 |
| `POST` | `/summary` | 指定した月次サマリページを今すぐ最新化する | 必要 |

リクエスト項目とレスポンスは [docs/エンドポイント.md](docs/エンドポイント.md) を参照。

## エラーレスポンス

```json
{
  "success": false,
  "code": "validation_error",
  "message": "金額は0円以外で入れてください。",
  "requestId": "9baff8f9-7f5b-4428-93d0-d5c0954d477c",
  "errors": [{ "field": "amount", "message": "金額は0円以外で入れてください。" }]
}
```

| ステータス | `code` | 内容 |
| --- | --- | --- |
| 400 | `invalid_json` | ボディが JSON として解釈できない |
| 400 | `validation_error` | 入力値が不正（`errors` に全件） |
| 400 | `not_a_summary_page` | 指定ページが月次サマリのデータソース配下にない |
| 400 | `summary_page_unavailable` | サマリページを読み取れない |
| 401 | `unauthorized` | API キーが不正 |
| 404 | `not_found` | 該当するエンドポイントがない |
| 409 | `summary_not_found` / `ambiguous_income` | 月次の入力の書き込み先が決まらない |
| 422 | `unreadable_mail` | 決済メールを読み取れない（書式変更の可能性） |
| 500 | `server_misconfigured` | サーバ側に `API_KEY` が未設定 |
| 500 | `internal_error` | 想定外のエラー |
| 502 | `notion_error` | Notion API との連携に失敗 |
| 503 | `notion_error` | Notion API のレート制限・タイムアウト（時間をおいて再試行） |

`requestId` はレスポンスヘッダ `X-Request-Id` と同じ値で、ログの突き合わせに使える。
Notion のエラーメッセージはログにのみ残し、レスポンスには `notionCode` だけを載せている。

