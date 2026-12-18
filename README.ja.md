# 活動ロギング基盤

**1日すべてが、記録されている。意志力なしで。**

[English](README.md) · [設計書](DESIGN.md) ·
[プライバシーポリシー](PRIVACY.ja.md)

![Cost: ¥0](https://img.shields.io/badge/cost-%C2%A50%20(free%20tiers)-brightgreen)
![Always on](https://img.shields.io/badge/always-on-blue)

## 得られるもの

朝Google Calendarを開くと、昨日がもうそこにある。ブロックとして。

```text
00:00–08:00  睡眠
09:00–12:00  Unity — プロジェクト作業   （中にClaude Codeセッション）
12:20–13:00  昼食
13:10–16:00  Unity — プロジェクト作業   （横道12分: ショッピングサイト）
17:40–18:25  Discord
23:10–23:40  スマホ — メルカリ、その後読書
```

誰も書き写していない。記憶から再構成もしていない。1日が進む間に、
いつものスマホとパソコンの上で勝手に積もったものである。そして
積もり続ける。¥0、無料枠、従量課金なしで。

スクリーンタイムの集計と違うのは、次の3点である。

- **計画と実際が、同じカレンダーに並ぶ。** 朝の計画と、実際に
  起きたことが横に並ぶので、ずれは推測ではなく見るものになる。
- **空白が区別される。** 睡眠、離席、本当に不明、は別のもので
  ある。カバレッジ（記録区間／起床時間）を日次で測り、不明な
  空白が減ることが完成の定義になる。
- **一度入れれば、ずっと記録される。** ブラウザ拡張は、入れて
  いる間ずっと、YouTubeのようなサイトをドメイン・タイトル・
  音声再生の有無まで記録し続ける。入れた全ての端末とブラウザで。
  Incognitoの使用も時間として見えるようになる。「Incognito」
  ブロックが、いつ・どれだけ使ったかを示し、何を見たかは決して
  記録しない。ブラウザ拡張が届かないスマホでは、メディア
  セッションがこの役目を担う。再生中のタイトルと再生アプリが
  イベント駆動で記録され、スマホのブラウザで見た動画も
  タイトル付きでカレンダーに残る。
- **横道が見える形で残る。** 1アプリ1ブロックで細切れにならず、
  短い横道は前後のブロックに畳まれ、長い横道は独立する。区間と
  実foreground時間は分けて持つので、「7時間スマホ」式の誤読は
  起きない。

## システム全体像

2つの層が捉え、サーバー1つが統合し、カレンダーが受け取る。

```mermaid
flowchart TB
  subgraph BASE["基盤層 — 1日の形"]
    P[スマホ<br/>アプリ別セッション]
    M[Macエージェント<br/>最前面アプリ・idle・ロック]
    W[Windowsエージェント<br/>前面アプリ・idle・ロック]
  end
  subgraph DETAIL["詳細層 — 中身"]
    B[ブラウザ拡張<br/>ドメイン・再生中]
    C[Claude Code hooks<br/>セッション・実行区間]
    H[後追いログ回収<br/>JSONL・Unity・履歴]
  end
  A[音声 — 次に合流<br/>声・会話・環境音]
  BASE --> I
  DETAIL --> I
  A -.-> I
  I[自分のCloudflare Worker<br/>ingest口1つ、端末別トークン] --> DB[(自分のD1<br/>生レコード、形式は1つ)]
  DB --> BL[ブロック化 — 決定的コード<br/>1アプリ1ブロック、横道は畳む]
  BL --> CAL[自分のGoogle Calendar<br/>専用カレンダー、差分書き込み]
  DB --> HB[死活監視<br/>途絶えた端末を報告]
```

全ソースが同じ時刻付きレコード形式で入るので、システムはソースを
足すことで育ち、パイプラインを作り直すことはない。生レコードは
D1に残り、ブロック化はサーバー側で再計算される。アルゴリズムを
良くすれば過去分も差分で書き直され、重複は出ない。取り込み・
ブロック化・カレンダー書き込みは決定的なコードで、AIが起きて
いなくても回る。LLMは日次要約を上に足す位置に置き、失敗しても
レコードは1件も欠けない。

## なぜ層なのか

基盤層だけでも1日の形は残る。どのアプリが時間を占めたか、いつ
離席したか、いつ寝たか。たいていの日は、それで「今日は何をして
いたか」に答えられる。

階層は基盤の中にもある。スマホのランチャーは、アプリと同列の
活動ではなく、アプリがその上で走る面であり、合間に戻る場所で
ある。だからランチャーの時間はホームの背景として扱う。自身の
ブロックは持たず、空白は不明ではなくホームと読め、ホーム画面に
長くいた場合は、別々のセッションを1つに貼り付けるのではなく、
区切りになる。

詳細層は、基盤に見えないものを埋める。ブラウザは基盤には1つの
アプリだが、拡張はどのドメインが中身だったか、何か再生中だったか
を知っている。エディタも1つのアプリだが、hooksはセッションの
区切りと並行実行を知っている。詳細ソースが1つ増えるごとに、
不明な空白が少しずつ減る。

音声は同じ動きの、もう一段上である。人は喋り、人は時間の上に
いる。記録形式には既に接続点（文字起こし、話者、信頼度、音声
自体への参照）が入っており、音声は、起きたブロックの隣に、同じ
タイムラインへ合流する。

## データは自分のもの

すべてを記録することが成り立つのは、データが自分のものである
からである。

- 保存先は**自分の**Cloudflareアカウントと**自分の**Google
  Calendarのみ。間に第三者のサーバーはなく、購読するものもない。
- 捉えるのはアプリ、ウィンドウ/タブタイトル、ドメイン、idle状態。
  キーストローク、スクリーンショット、ページ本文、フォーム入力は
  捉えない。Incognito/Privateの中身は私的なままで、記録される
  のは使った事実と長さだけ。それも拡張をIncognitoで許可した場合
  のみである。URLは既定でドメインまでに落とす。
- 除外リストに一致するレコードはingestで落ちる。除外区間は時間の
  区間だけが残り、カバレッジは正直に保たれる。
- 端末ごとに書き込み専用トークン。漏れても被害はその端末の偽
  データ注入までで、履歴は読めない。失効はsecret差し替えのみ。

## コンポーネント

| 層 | コンポーネント | 役割 |
|---|---|---|
| 基盤＋詳細 | ScreenTime Bridge（Android） | スマホのアプリ別セッション。当日分＋日次、heartbeat付き。再生中はメディアセッションのタイトルと再生アプリも記録（通知へのアクセス許可が一回必要。通知自体は読まない） |
| 基盤 | [`agent-mac/`](agent-mac/README.md) | Swiftエージェント。最前面アプリ、タイトル、idle、ロック。launchd |
| 基盤 | [`agent-windows/`](agent-windows/README.md) | Go単一exe。前面アプリ、タイトル、idle。自動起動 |
| 詳細 | [`browser-extension/`](browser-extension/README.md) | Chrome/Edge MV3。ドメイン、再生中フラグ、除外リスト |
| 詳細 | [`claude-hooks/`](claude-hooks/README.md) | Claude Code hooks＋過去セッションのJSONL回収 |
| サーバー | [`worker/`](worker/README.md) | ingest、D1、死活監視、ブロック化、カバレッジ、Calendar書き込み |
| 次 | 音声 | 声と環境音を、同じスキーマ・同じタイムラインへ |

## クイックスタート

自分のCloudflareアカウント（無料枠で足りる。想定負荷は1日数百
リクエスト）と、Calendar出力用のGoogleアカウントを用意する。

```sh
# 1. サーバー: D1作成、スキーマ適用、secret設定、デプロイ。
#    OAuth同意画面の順序を含む手順は worker/README.md。
cd worker
npx wrangler d1 create activity-logging
npx wrangler d1 execute activity-logging --remote --file=migrations/schema.sql
npx wrangler secret put DEVICE_TOKENS   # JSON: {"win-home":"<token>", ...}
npx wrangler secret put READ_TOKEN
npx wrangler deploy

# 2. 基盤層を端末ごとに1つ（configは各README参照）:
#    macOS:   agent-mac/README.md
#    Windows: agent-windows/README.md
#    Android: ScreenTime Bridge

# 3. 詳細層を、欲しいところに:
#    browser-extension/README.md · claude-hooks/README.md
```

読み取りトークンで `GET /health/devices` を見ると各端末と直近の
heartbeatが確認でき、ブロックは専用カレンダーに現れる。OAuth
同意画面は同意の前に本番公開しておくこと。refresh tokenが7日で
失効するのを避けるためである（手順は
[`worker/README.md`](worker/README.md)）。

## ペルソナモード: 4カレンダー（任意）

既定ではアプリごとにブロックが出ます。ペルソナモードでは
スマホの1日を最大4つのカレンダーで読みます。スマホ利用
（長い汎用バー、詳細は説明のタイムライン）、適切な利用
（ハイライト）、不適切な利用（マーク）、PCです。それぞれ
目的ごとに表示を切り替えられます。分類は単純で、判定は
システムではなく自分の設定です。アプリごとに適切・観察
する・減らすの3択と、時間の長さが問題になる場合だけ上限
（既定: 動画60分超、ゲーム20分超、目的不明のスマホ利用
120分超。調整可能）を設定します。ジャンルはスマホ側が送る
属性（ApplicationInfo.category）で、表示区分ではありません。
既定で適切なのは、カレンダー・予定調整、1時間以内の連絡、
文書・棚卸し、インプット・学習です。不適切なのは、上限を
超えた減らす対象、長時間の動画・ゲーム、適切なものを含ま
ない目的不明の長いスマホ利用です。

適切な利用・不適切な利用カレンダーを作り、そのIDを
`CALENDAR_IDS` の `appropriate` / `inappropriate` に
`smartphone` / `pc` と並べて入れます。IDのないビューは
書かずに飛ばします。`persona.example.json` をコピーして
リストを編集し、Workerの環境変数 `PERSONA_CONFIG` に設定
します。同梱の例は Slack と LINE を観察し、適切リストは
空で、減らすのはゲーム1つだけです。Bumble や Muse は
汎用のスマホ利用です。環境変数を外せば既定に戻ります。

スマホからのクイック変更: ScreenTime Bridge（v2.3以降）の
ペルソナ編集画面で、アプリを適切・観察する・減らすの
どれかに入れ、3つの上限を調整して保存します。保存は
`PUT /persona?device=android` で D1（`persona_configs`）に
入り、次回のブロック計算から反映されます。端末リストが
`PERSONA_CONFIG` より優先されます。`GET /persona` は今日の
午後の集中（適切＋観察するアプリと12:00から今までの
実利用）も返します。

## 現在地と、次

基盤はできていて、サーバーは稼働している。ingest、死活監視、
span/active分離を含むブロック化、カバレッジ、差分Calendar
書き込みはデプロイ済みで単体テストを通り、スマホ・Mac・Windowsの
エージェントと、ブラウザ拡張・Claude Code hooksはインストール
できる状態にある。

次はこの順である。最初の数日がカレンダーに残るのを見る。Unity/OS
ログの後追い補完。分類ルールの棚卸しと保持期間プルーニング。
そして音声。声も、会話も、環境音も、他のすべてと同じタイム
ラインの上に置いて、絵を完成させる。

## ドキュメント

- [DESIGN.md](DESIGN.md) — 設計書全体。目的、スキーマ、
  プラットフォーム表、ブロック化アルゴリズム、プライバシー、
  コスト、構築順序。
- コンポーネントREADME: [worker](worker/README.md) ·
  [agent-windows](agent-windows/README.md) ·
  [agent-mac](agent-mac/README.md) ·
  [browser-extension](browser-extension/README.md) ·
  [claude-hooks](claude-hooks/README.md)

## Contributing

IssueとPull Requestを歓迎する。コードは各言語（JavaScript、Go、
Swift、Python）のGoogleスタイルガイドに従い、コメント様式と命名規約
もそれに揃える。提出前にコンポーネントのテストを実行すること:

- `worker/` と `browser-extension/` で `node --test`
- `agent-windows/` で `go test ./...`
- `agent-mac/` で `swift test`
- `claude-hooks/` と `prototype/` で `python3 -m unittest`

## ライセンス

[Apache License, Version 2.0](LICENSE) で提供する。
