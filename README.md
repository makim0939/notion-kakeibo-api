# notion-kakeibo-api

**完全自分用サービス。** \
iPhoneショートカットから手間なくに支出を記録。Notionで家計簿管理。

## 家計簿管理フロー

- 現金での支払いは、支出名と金額を入力します。
- カードでの支払い（カードに紐づくQR決済も含む）は、必要な操作はありません。

あとは、カテゴリの分類、Notion家計簿に登録、月次サマリ更新まで自動でやってくれます。



```mermaid
flowchart LR

subgraph iphone["iPhone ショートカット"]
  notice["自動：楽天カード<br>アプリの通知"]
  cash["手動：現金の<br>名前と金額を入力"]
  paypay["手動：PayPayの<br>取引履歴を共有"]
end

subgraph gas["Google Apps Script"]
  mail["自動：Gmailの<br>決済メールを読む<br>（15分ごと）"]
  monthly["手動：給料・<br>貯金・投資を入力<br>（月1回）"]
end

subgraph server["⭐️Notion Kakeibo API⭐️<br>（Cloudflare Workers）"]
  newExpense["支出登録<br>重複チェック、<br>カテゴリ自動決定"]
  updateSummary["月次サマリ更新<br>支出と収入を集計<br>（毎時）"]
  saveMonthly["月次の入力を保存"]
end

subgraph notion["Notion"]
  ExpenseDB[("支出DB")]
  KakeiboDB[("家計簿DB<br>（月次サマリ）")]
  IncomeDB[("収入DB")]
end

notice --> newExpense
cash --> newExpense
paypay --> newExpense
mail --> newExpense
monthly --> saveMonthly
newExpense --> ExpenseDB
updateSummary --> KakeiboDB
saveMonthly -- 貯金・投資 --> KakeiboDB
saveMonthly -- 給料 --> IncomeDB
```

## エンドポイント

| メソッド | パス | 内容 | 認証 |
| --- | --- | --- | --- |
| `GET` | `/` | 死活確認。`OK` を返すだけ | 不要 |
| `GET` | `/health` | 疎通確認 | 不要 |
| `GET` | `/categories` | 登録できるカテゴリと支払い方法の一覧 | 必要 |
| `POST` | `/expenses` | 支出を1件登録する | 必要 |
| `POST` | `/imports/mail` | 決済メールを1通受け取り、明細を登録する | 必要 |
| `POST` | `/imports/notification` | 楽天カードと PayPay のアプリの通知を受け取り、利用の直後に登録する | 必要 |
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

