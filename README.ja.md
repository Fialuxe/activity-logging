# 活動ロギング基盤

**1日すべてが、記録されている。意志力なしで。**

スマホ、PC、ブラウザ、そしてやがて音声。やったことすべてが1本の
タイムラインに流れ込み、Google Calendarにブロックとして残る。
後から1日はそこにある。思い出す必要も、再構成する必要も、
書き写す必要もない。しかも無料枠で回る。**¥0、従量課金なし、
常時稼働。**

[English](README.md) · [設計書](DESIGN.md) ·
[プライバシーポリシー](PRIVACY.ja.md)

![Cost: ¥0](https://img.shields.io/badge/cost-%C2%A50%20(free%20tiers)-brightgreen)
![Always on](https://img.shields.io/badge/always-on-blue)

## 考え方

人はだいたいスマホを使い、作業にはPCを使う。人は喋る。人は時間の
上にいる。それらを自動で捉えてうまく統合できれば、「今日は何を
していたか」は記憶のテストではなく、ただ見るものになる。

このプロジェクトが作るのは、その基盤である。

- **全ソースが同じ記録形式。** スマホのセッション、PCの前面
  ウィンドウ、ブラウザのタブ、Claude Code hooks、回収したログ。
  すべて時刻付き活動レコードとして同じingest口に入る。音声の
  文字起こしも、環境音も、朝の計画も同じ形に差し込める。基盤は
  ソースを足すことで育ち、パイプラインを作り直すことはない。
- **1本のタイムラインを、カレンダーへ。** レコードはブロック化され、
  専用のGoogle Calendarへ書かれる。1アプリ1ブロックで細切れに
  ならず、短い横道は前後ブロックのdescriptionに畳まれ、長い横道は
  独立ブロックになる。横道は平均化されて消えず、見える形で残る。
- **正直な時間。** ブロックの区間と、その中の実foreground時間を
  分けて持つ。「7時間スマホ」式の誤読は起きない。
- **縮むのが見えるカバレッジ。** 「すべて記録」の達成度を日次で
  測る。記録区間／起床時間、空白は睡眠／AFK／不明に分類する。
  不明な空白が減ることが完成の定義で、それは感覚ではなく数字で
  ある。
- **止まったら、気づく。** 各端末がheartbeatを送る。途絶えた端末は
  翌朝に報告される。欠けを何週間も後で発見する形にならない。
- **決定的な核。** 取り込み・ブロック化・カレンダー書き込みは
  通常のコードで、AIが起きていなくても回る。LLMは日次要約や分類の
  補助を上に足す位置に置き、失敗してもレコードは1件も欠けない。
- **構造的に¥0。** Cloudflare Workers + D1の無料枠とGoogle
  Calendar APIで回る。無料上限を超えると課金ではなくエラーに
  なるため、費用が静かに増えることはない。定額か無料かで、
  従量課金はない。

## 構成

```mermaid
flowchart LR
  A[Android<br/>ScreenTime Bridge] --> I
  B[Win/Mac<br/>エージェント] --> I
  C[ブラウザ拡張<br/>tab title/URL] --> I
  D[Claude Code hooks] --> I
  E[後追いログ回収<br/>JSONL/Unity/履歴DB] --> I
  I[Cloudflare Worker<br/>POST /ingest<br/>端末別writeトークン] --> DB[(D1<br/>生レコード)]
  DB --> CRON[Cron 深夜・分割実行<br/>ブロック化（決定的コード）]
  CRON --> CAL[Google Calendar<br/>専用カレンダー群<br/>冪等書き込み]
```

生レコードはD1に残るので、ブロック化はサーバー側で再計算できる。
アルゴリズムを良くすれば過去分も冪等に書き直せる。記録形式には
音声の接続点（文字起こし、話者、信頼度、音声自体への参照）が
既に入っており、音声は同じタイムラインに合流する。

## コンポーネント

| コンポーネント | 役割 |
|---|---|
| [`worker/`](worker/README.md) | ingest、D1保存、死活監視、ブロック化、カバレッジ、Calendar書き込み、夜間cron。デプロイ済み・動作確認済み、テスト38件 |
| [`agent-windows/`](agent-windows/README.md) | Go単一exe。前面アプリ＋ウィンドウタイトル＋idle、ローカルキュー、バッチ送信、自動起動。テスト21件 |
| [`agent-mac/`](agent-mac/README.md) | Swiftエージェント。frontmostアプリ、Accessibilityタイトル、idle、launchd |
| ScreenTime Bridge（Android） | スマホ利用セッションをingestへ二重書き＋heartbeat |
| [`browser-extension/`](browser-extension/README.md) | Chrome/Edge MV3拡張。タブtitle/domain、audible、除外リスト。テスト26件 |
| [`claude-hooks/`](claude-hooks/README.md) | Claude Code hooks（プロンプト点、実行中の受動区間）＋JSONL回収。テスト15件 |
| 音声 | 24時間録音→文字起こし・環境音レコードを同じスキーマへ。絵を完成させる一歩 |

## クイックスタート

自分のCloudflareアカウント（無料枠で足りる）と、Calendar出力用の
Googleアカウントを用意する。

```sh
# 1. サーバー: D1作成、スキーマ適用、secret設定、デプロイ。
#    OAuth同意画面の順序を含む手順は worker/README.md。
cd worker
npx wrangler d1 create activity-logging
npx wrangler d1 execute activity-logging --remote --file=migrations/schema.sql
npx wrangler secret put DEVICE_TOKENS   # JSON: {"win-home":"<token>", ...}
npx wrangler secret put READ_TOKEN
npx wrangler deploy

# 2. PCごとにエージェントを1つ（configは各README参照）:
#    Windows: agent-windows/README.md
#    macOS:   agent-mac/README.md
```

読み取りトークンで `GET /health/devices` を見ると、各端末と直近の
heartbeatが確認できる。Calendar書き込みはGoogle側secretが揃うと
有効になる。OAuth同意画面は同意の前に本番公開しておくこと。
refresh tokenが7日で失効するのを避けるためである
（手順は [`worker/README.md`](worker/README.md)）。

## プライバシーは設計そのもの

すべてを記録することが成り立つのは、データが自分のものである
からである。

- データの保存先は**自分の**Cloudflareアカウントと**自分の**
  Google Calendarのみ。間に第三者のサーバーはない。
- エージェントが捉えるのはアプリ、ウィンドウ/タブタイトル、idle
  状態。キーストローク、スクリーンショット、ページ本文、フォーム
  入力は捉えない。Incognito/Privateは私的なままである。
- URLは既定でdomainまでに落とす。
- 除外リストに一致するレコードはingestで落ちる。除外区間は時間の
  区間だけが残り、カバレッジは正直に保たれる。
- カレンダーのdescriptionはアプリ名・active時間・横道の記録のみ。
  タイトル全文は自分のデータベースの中に留まる。
- 端末ごとに書き込み専用トークン。漏れても被害はその端末の偽データ
  注入までで、履歴は読めない。失効はsecret差し替えのみ。

## コスト

| 項目 | 費用 |
|---|---|
| Cloudflare Workers + D1 + Cron | ¥0（無料枠。超過はエラーで停止） |
| Google Calendar API | ¥0 |
| エージェント/拡張（自作） | ¥0 |
| 要約用LLMサブスク（任意） | 既存契約の範囲。無くても基盤は回る |

想定負荷は1日数百リクエスト・約1万レコードで、無料枠に十分収まる
（設計書§6）。

## 現在地と、次

基盤はできていて、サーバーは稼働している。ingest、死活監視、
span/active分離を含むブロック化、カバレッジ、Calendar書き込みは
デプロイ済みで単体テストを通り、Windows・Mac・Androidの
エージェントはインストールできる状態にある。

次はこの順である。

1. エージェントを実機に入れ、最初の数日がカレンダーに残るのを見る。
2. Unity/OSログの後追い補完。
3. 分類ルールの棚卸し運用、保持期間プルーニング、過去データ移行。
4. 音声が同じスキーマで合流する。声も、会話も、環境音も、他の
   すべてと同じタイムラインの上に。

## ドキュメント

- [DESIGN.md](DESIGN.md) — 設計書全体。目的、スキーマ、
  プラットフォーム表、ブロック化アルゴリズム、プライバシー、
  コスト、構築順序。
- コンポーネントREADME: [worker](worker/README.md) ·
  [agent-windows](agent-windows/README.md) ·
  [agent-mac](agent-mac/README.md)

## Contributing

IssueとPull Requestを歓迎する。コードは各言語のGoogleコメント
様式・命名規約（JavaScript、Go、Swift、Kotlin）に従う。提出前に
コンポーネントのテストを実行すること（`worker/` で `node --test`、
`agent-windows/` で `go test ./...`、`agent-mac/` で `swift test`）。

## ライセンス

ライセンスは所有者が決定する（TBD）。ライセンスファイルが追加される
までは全権利留保とする。
