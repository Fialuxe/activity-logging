# 活動ロギング基盤 設計書

2026-12-18作成。数値・仕様は同日に公式ソースで検証した時点のもの。
状態: §11手順2–7を実装済み（2026-12-18、サーバーデプロイ済み）。カレンダー書き込みはサーバー一本化を決定（§17）。経過はWORKLOG.md。

## 1. 目的と原則

意志力を使わず、自分が何をやっているかをすべて記録する基盤を作成する。現状のシステムはスマートフォンの利用記録のみで、しかも前日分までしか残らず、PCでの作業やブラウジングは記録されず、記録が止まっても気づく手段がないといった問題があり、ユーザーは自身の活動をすべて自身で記憶し、あとで手動で記録する必要があった。記憶に頼る記録は漏れ、後から思い出す過程で歪む。記録されていない時間は空白として残るだけで、その空白が休息だったのか、横道だったのか、単に記録が止まっていたのかを区別できない。結果として、1日を振り返って計画を直すための材料が得られず、横道に時間を使ったこと自体にも気づけず、記録の欠けに気づけないまま、記録は意志力に依存し続ける。このシステムはスマートフォン、PC、音声、その他モダリティを統合し、Google Calendarに反映するものであり、音声（24h録音）が後から加わればある程度完成する。今作るのは音声や他モダリティを除いた機能を実装したものであり、今後拡張できるベースで、音声自体は今回はトランスクリプション、および環境音の処理などの都合から対象外とし、本システムが完成した後に拡張するものとする。

本システム実装における制約は次の通り。

- Always available。コストは定額（既存のClaude/ChatGPT契約）か無料
  （Cloudflare/GAS）。従量課金は不可。
- 対象: スマホ（既存。欠陥は§15、修正は§16）、家Windows、家Mac、個人Windowsラップトップ、
  大学Windows、Claude Codeのセッション記録。
- 出力: Google Calendarへの自動ブロック書き込み。ブロック原則は
  「予定は1アプリにより侵食されたものなので、特段事情を除いて複数アプリは
  混ざらないべき、細切れになりすぎないべき（スマホ全てが悪ではない）」。一方で、高速スワップや並列して複数アプリを使うこともありうる。この場合は§7の寄り道の畳み込みと受動フラグで処理し、無理に1アプリへ寄せない。
- 処理はバッチでよく、端末内で完結する必要もない。（Cloudにデータを送り、コンピューティングリソースが高いデバイスで処理することもOk）常駐が動作を重くしないことを要件とする。
- 横道も記録する（例: Amazonで関係ないものを見ている）。
  可能なかぎりブラウジング内容も記録する。
- 特定のAIエージェントへの依存は避けられる所では減らす。AIエージェントが
  ループ内にいなくても回ること。ただし、通常アルゴリズムで困難な点は利用を許容する。

## 2. 構成

```mermaid
flowchart LR
  A[Android<br/>ScreenTime Bridge] --> I
  B[Win/Mac<br/>自作エージェント] --> I
  C[ブラウザ拡張<br/>tab title/URL] --> I
  D[Claude Code hooks] --> I
  E[後追いログ回収<br/>JSONL/Unity/履歴DB] --> I
  I[Cloudflare Worker<br/>POST /ingest<br/>端末別writeトークン] --> DB[(D1<br/>生レコード)]
  DB --> CRON[Cron 深夜・分割実行<br/>ブロック化（決定的コード）]
  CRON --> CAL[Google Calendar<br/>専用カレンダー群<br/>冪等書き込み]
```

- 取り込み・ブロック化・カレンダー書き込みは決定的なコードを基本とし、
  通常アルゴリズムで困難な分類等だけLLM補助を許容する（§8）。
  Cloudflare無料枠で完結し¥0。失敗しても翌日に再実行すれば直る。
- Claude/ChatGPTサブスクは常時処理層にならない（§8）。
  役割は日次要約・分類補助までで、無くても基盤は回る。
- なお、この目的を達成する既存機能としてActivityWatchなどが存在する。
  これを採用しない理由は、カスタムエンドポイントへの送信口がなく、
  結局転送部を全端末分自作することになるためである。詳細は付録Aに記述する。

## 3. 共通ingestスキーマ

全ソースは「時刻付き活動レコード」の列として同じ形で入る。
音声も朝の計画もこの形で後から合流する。

```jsonc
{
  "device": "win-home",          // 端末ID
  "source": "pc-agent",          // pc-agent | browser-ext | claude-hook |
                                 // screentime-bridge | log-harvest |
                                 // audio (将来) | morning-plan (将来)
  "kind": "foreground",          // foreground | afk | tab | prompt |
                                 // session | transcript | plan | ...
  "start": "2026-12-18T09:00:00+09:00",
  "end":   "2026-12-18T09:12:00+09:00",   // 点イベントは start=end
  "app": "Unity",                // アプリ名（正規化前でよい）
  "title": "ExampleProject - Unity 6",   // ウィンドウ/タブタイトル
  "domain": "amazon.co.jp",      // ブラウザ時のみ。full URLは任意
  "project": "example-project",           // cwd等から取れる場合
  "input_active": true,          // 入力があったか（AFK判定用）
  "passive": false,              // Claude実行中・音声再生等の受動活動
  "schema_version": 1,
  "clock_offset_ms": 0,          // 端末時刻と受信時刻の差（§14-4）
  "idempotency_key": "win-home:2026-12-18T09:00:00:unity",
  "meta": {}                     // ソース固有の追加情報
}
```

- 送信はバッチ（数分〜15分ごと、または日次）。端末側にローカルキューを持ち、
  失敗したら次回に再送。`idempotency_key`の一意制約で二重取り込みを防ぐ。
- 生レコードはD1に保持し、ブロック化はサーバー側で再計算できる。
  アルゴリズムを直したら過去分も書き直せる（冪等マーカーで置き換え）。
- 音声の接続点: VAD（音声区間検出）で区間化し、文字起こし・環境音ラベルを
  `source:"audio", kind:"transcript"`のレコードとして同じ口に入れる。
  追加フィールドは`meta.transcript`（本文）、`meta.speaker`（自分/他者/環境音）、
  `meta.confidence`、`meta.audio_ref`（音声自体への参照。文字起こしは
  派生物として後付けできる形にする）。ブロック化側は「音声レコードが
  重なる区間は会話・外出等の文脈としてdescriptionに付記」する形で合流し、
  再設計は要らない。朝の計画も`kind:"plan"`で入り、plannedとactualの
  突き合わせに使える。

## 4. プラットフォーム

| 環境 | 取得方法 | インストール/権限 | 取れるもの | 制約 |
|---|---|---|---|---|
| Android | ScreenTime Bridge（既存） | 済 | アプリ別セッション | カレンダーへは書かない（§17）。欠陥は§15 |
| 家Windows | 自作エージェント（Go単一exe）＋ブラウザ拡張 | 管理者不要。HKCU Run/スタートアップで自動起動 | foregroundアプリ、ウィンドウタイトル、idle、タブtitle/URL | 権限ゲートなし。未署名exeのSmartScreen警告はローカル配置なら出にくい |
| 個人Winラップトップ | 同上 | 同上 | 同上 | バッテリー配慮でポーリング間隔を伸ばす余地 |
| 家Mac | 自作エージェント（Swift、launchd常駐）＋ブラウザ拡張 | Accessibility許可1つ（ウィンドウタイトル用）。frontmostアプリ名とidleは許可なし | 同上 | Screen Recording/Full Disk Accessは不要。署名が不安定だと更新のたびにTCC許可が剥がれるので、.appバンドル＋安定した署名にする |
| 大学Windows | 優先順: (1)自作exeが置ければ同上 (2)ブラウザ拡張のみ (3)履歴DB＋アプリログの後追い回収 | 管理者なし想定。ポータブルexe＋HKCU自動起動が通るかは実機確認が先 | 通れば同上。通らなければタブ情報と訪問時刻列のみ | AppLocker/WDAC有効だとユーザー領域のexeは全滅。プロファイル非永続だと自動起動もキューも消える。拡張もポリシーで塞がれうる。利用規程上、個人のロギングソフトを入れてよいかも要確認 |

ブラウザはEdge / Chromeに統一する。拡張はChromium系1コードベースで
全PCを賄い、Firefox/Safari対応は作らない（MacでもEdge/Chromeを使う）。

| ブラウザ | 自作拡張 | 備考 |
|---|---|---|
| Chrome / Edge | ◎ unpacked常駐可（Developer mode維持が条件） | 恒常化するならWeb StoreのUnlisted/Private公開で自動更新 |
| Firefox / Safari | 対象外 | 統一により不要 |

## 5. エージェントの選択

### 自作の小さなエージェント（Win: Go / Mac: Swift）

- Windows: `GetForegroundWindow`＋`GetWindowTextW`＋`GetLastInputInfo`。
  標準ユーザーモードAPIで、管理者もフックも不要。2〜5秒ポーリングし、
  変化した時だけイベント化。CPU負荷は無視できる水準。
- macOS: `NSWorkspace.frontmostApplication`（許可不要）＋Accessibility APIで
  ウィンドウタイトル＋`CGEventSource.secondsSinceLastEventType`でidle（許可不要）。
- ブラウザ内訳は自作heartbeat拡張（`tabs`＋`alarms`＋`idle`権限、
  content script不要、送信先originだけhost permission）。
  タブ切替で即時heartbeat＋30〜60秒周期。MV3のservice workerは30秒で
  寝るので、状態は`storage.local`のキューに置く。
- 言語はWindowsがGo（単一静的exe、Win32をsyscallで直接叩ける）、
  MacがSwift（AX/AppKitを素直に使える）。共有するのはJSONスキーマと
  エンドポイントだけ。

### アプリログ（後追い補完、エージェント不要）

| ソース | 取れるもの | 評価 |
|---|---|---|
| Claude Code hooks | UserPromptSubmit/SessionStart/SessionEnd/Stopで自前エンドポイントへPOST（公式機能） | ◎ 本命。時刻は受信側で打つ |
| Claude Code JSONL（`~/.claude/projects/...`）＋`history.jsonl` | 発話時刻列、cwd。既定30日で削除（`cleanupPeriodDays`で延長可） | ○ 過去分補完。形式は内部仕様で変わりうる |
| Unity Editor.log | 起動/compile/Play Mode出入り。行ごとの時刻は既定で付かない | ○ `-timestamps`か自作Editorスクリプトで時刻付きにすると◎ |
| ブラウザ履歴DB | 訪問時刻列（滞在時間は信頼できない。タブ切替は残らない） | △ 拡張が落ちていた期間の穴埋め |
| OSログ | Win: Kernel-Power 42/107（sleep/wake、標準ユーザー可）。Securityログのlock/unlockは管理者要。Mac: `pmset -g log`（sleep/wake、sudo不要、保持1〜2週間） | ○ 定期回収が前提 |
| VS Codeログ / Git / shell履歴 | セッション開始・プロジェクトの弱信号 | △ |
| Slack/Discord/Teams presence | tokenなしでは不可 | ✕ ウィンドウタイトルで代替 |

## 6. バックエンド: Cloudflare Workers + D1（無料）

無料枠（2026-12-18時点）と想定負荷
（≤500リクエスト/日、約1万レコード/日、ブロック30〜100件/日）:

| 資源 | 想定使用/日 | 無料上限 | 使用率 |
|---|---|---|---|
| Workerリクエスト | 約500 | 100,000/日 | 0.5% |
| D1行書き込み（1万レコード＋index1つ） | 約20,000 | 100,000/日 | 20% |
| D1行読み取り（日次マージ、indexあり） | 1〜2万 | 5,000,000/日 | <0.5% |
| Calendar書き込み | 約50 | 600/分/ユーザー | 僅少 |

設計で吸収する制約:

- WorkerのCPU上限10ms/回（HTTP・Cron共通、fetch待ちは数えない）。
  集計はSQL側に寄せ、JSで重い処理をしない。
- subrequest上限50/回（無料枠）。Calendar insertが1件=1回なので、
  深夜Cronを5分間隔で回し、1回あたり最大40件ずつ分割処理する。
  処理済みブロックと書き込み済みevent IDはD1に記録し、冪等に再試行する。
- D1は1DB最大500MB。生レコードはマージ後に30〜90日で削除/丸める。
- KVは書き込み1,000回/日しかなく、append主体のログには不向き
  （ScreenTime Bridgeの日次1回とは負荷の形が違う）。D1を使う。
- 無料枠超過は課金でなくエラーになる（fail-closed）。¥0が構造的に守られる。

GAS（Google Apps Script）も負荷的には収まる（トリガー実行90分/日、
Calendar作成5,000件/日等）し、CalendarAppでOAuth管理が消えるのが利点。
ただしingest口がヘッダなし・ステータスコードなし・リダイレクト必須で、
保存もSheetsが実質のDBになる。数年無人で回す前提ではCloudflare+D1が
形が良い。GASは「セットアップ最小」を優先する場合の代替。

### Google Calendar書き込みの認証

- GCPプロジェクトでCalendar APIを有効化し、OAuth同意画面を
  先に「本番」へ公開してから同意する。Testing状態のままだと
  refresh tokenが7日で失効する（これが一番の罠）。
- scopeは`calendar.events.owned`（自分の専用カレンダーへの書き込みに十分）。
- refresh token等はWorker secretsに保存。日次Cronが使うので
  「6ヶ月未使用で失効」にも当たらない。
- 代替: 専用カレンダーをサービスアカウントに共有する方法もある
  （同意画面不要、ただし秘密鍵管理とJWT署名が増える）。

## 7. ブロック化アルゴリズム

部品は既存ツール・研究で実績のあるものの組み合わせ。
「1アプリ1ブロックでCalendarに出す」部分だけが自作の新規部分。

```
生レコード
→ 0. 正規化（UTC化、重複除去）
→ 1. heartbeat結合（同一データが5〜10秒以内なら延長。ActivityWatch方式）
     ＋5秒以下の空隙を埋める（flood）
→ 2. AFK除去: PCは5分無入力で遡及トリム（RescueTime方式。
     音声再生・通話・Claude実行中は受動activeとして保持）、
     スマホは画面OFFで終了
→ 3. 分類: regexルール（project/path/domain > app > title、priority付き）
     → category ＋ detour候補フラグ
→ 4. ブロック化（デバイスごと）:
     ・5秒以下はノイズとして破棄（ManicTime方式）
     ・同一アプリの再出現は、間がidleのみで10分以内なら結合
       （ただし間にdetourブロックが挟まる場合は結合しない。戻りが見える形を残す）
     ・2分未満の寄り道は独立ブロックにせず、前後ブロックのdescriptionに
       「↪ Amazon 1分」と記録（横道の記録と断片化防止の両立）
     ・2分以上は独立ブロック（1アプリ1ブロック原則）
→ 5. セッション付与: 15分超の空白でデバイスセッション境界（WakaTime方式）、
     30分超でworking-sphere境界として付記
→ 6. detour判定: アンカー（直前30分の支配的カテゴリ）と不一致＋
     A-B-A戻りパターン＋キーワード救済（部品購入のAmazon等）。
     ラベルは断定せず「detour候補」
→ 7. デバイス間: デバイス別カレンダーへ並行出力（重なりはそのまま見せる）。
     合計時間の集計時だけ優先順位（入力あり > 通話/音声 > Claude待ち >
     idle foreground）で二重計上を除く
→ 8. Calendar出力: 冪等マーカー（device+日付）で再実行時に置き換え
```

パラメータの根拠: idle閾値は既存ツールで3〜10分に分布し正解はない。
読書・思考・Claude Codeの待ちを切り捨てたくないなら5分寄り。
15分/30分/2分/10分はいずれも初期値で、自分のログのイベント間隔分布を
一度プロットして二峰性の谷に閾値を置くのが最も根拠のある調整
（Mehrzadi & Feitelsonの個人別閾値の提案）。
González & Mark（CHI 2004）では人は平均約3分でイベントを切り替えるので、
素のforeground切替をそのまま出すと1日数百ブロックになる。
minimum durationと寄り道の畳み込みが必須なのはこのため。

カレンダーの分け方: 既存の「Smartphone」はそのままに、PC用に「PC」
カレンダーを新設して並行表示するのが推奨（RescueTimeも専用カレンダー方式。
plannedとactualは混ぜないのが慣習）。1つに寄せる場合は優先順位で
重なりを切る方式に切り替え可能。

## 8. 定額サブスクは処理層になるか（結論: ならない）

2026-12-17時点の公式ドキュメントで確認:

- Claude/ChatGPTともスケジュール実行はあるが最短約1時間間隔、
  実行回数・使用量上限があり、承認待ちで止まることがある。
  Claude Codeのcloud scheduled tasksはresearch preview。
- ローカルの活動データを自動で吸い上げる口がない。
  クラウド側に既にあるデータ（リポジトリ、Drive、コネクタ）だけ処理できる。
- 任意プログラムから呼べるAPIはPro/Plusに含まれない。
  Max/ChatGPT Proには月額分のAPIクレジットが付くが、上限付き従量の
  前払いで、呼び出し側の実行基盤は別途必要。

役割分担: 取り込み・ブロック化・書き込みは決定的コード（本設計）。
LLMは日次1回の要約・タイトル付け・分類補助に置く。
失敗してもログ自体は欠けない位置に置くのが条件。

## 9. プライバシー/セキュリティ

- ウィンドウタイトルとブラウジング内容は機微情報。保存先は
  本人のCloudflareアカウント（D1）と本人のGoogle Calendarのみ。
- 認証はScreenTime Bridge方式を踏襲: 端末ごとに書き込み専用トークン、
  読み取りは読み取り専用トークン。端末トークンが漏れても
  被害は偽データ注入までで履歴は読めない。失効はsecret差し替えのみ。
- 集めないもの: キーストローク、スクリーンショット、ページ本文、
  フォーム入力。URLは既定でdomainまで（full URLは任意設定）。
  Incognito/Privateは記録しない。
- 除外リスト（タイトル/ドメイン単位で記録しない指定）を最初から持つ。
- 大学PCでは、自分の活動だけを記録する場合でも利用規程の確認が先。

## 10. コスト

| 項目 | 費用 |
|---|---|
| Cloudflare Workers + D1 + Cron | ¥0（無料枠、超過はエラーで停止） |
| Google Calendar API | ¥0 |
| エージェント/拡張（自作） | ¥0 |
| Claude/ChatGPTサブスク（任意、要約用） | 既存契約の範囲。無くても回る |
| 合計 | ¥0（定額契約を除く） |

## 11. 構築順序

1. 大学PCの実機確認（半日）: ポータブルexe実行、HKCU自動起動、
   再ログイン後の永続性、WorkerへのHTTPS POST、拡張の可否、利用規程。
   ここが通るかどうかで大学側の構成が決まるので、作る前に確かめる。
2. ingest＋D1＋スキーマ（Worker拡張）: 共通レコードの受け口と保存。
   ScreenTime BridgeのWorkerに相乗り可能。あわせてheartbeat死活監視
   （§14-2）と、ScreenTime Bridgeの生セッション二重書き（§16-1,3）を入れる。
3. Windowsエージェントv1（家Win＋ラップトップ）: foreground＋title＋idle、
   ローカルキュー、バッチ送信。ブラウザはタイトルで代替（URLなし）。
4. ブロック化＋Calendar書き込み（Cron分割実行、冪等、差分書き込み§17）。
   span/active分離とカバレッジ指標（§14-1）もここで出す。ここまでで
   「PCの1日がCalendarに出る」が成立する。ScreenTime Bridge側の
   カレンダー直接書き込みは止め、アプリはサーバーの状態表示に回る（§17）。
5. ブラウザ拡張（Chrome/Edge）: タブtitle/URL/domain、audible。
   横道検出の精度がここで上がる。
6. Macエージェント（Swift、Accessibility許可、launchd）。
7. Claude Code hooks＋JSONL回収: プロジェクト単位の作業ブロック、
   受動時間（Claude実行中）の付記。`cleanupPeriodDays`の延長もここで。
8. 大学PC展開（1の結果次第。駄目なら拡張＋履歴回収のみ）。
9. 後追い補完（Unityログ、OS sleep/wake、履歴DB）と分類ルールの棚卸し運用。
10. （将来）音声を同じスキーマで合流。日次要約をサブスクのscheduled taskで。

## 12. 未決事項

- 大学PC: AppLocker/ポリシーの実態。Edge/Chrome拡張が入れられるか。
  個人ロギングソフトの利用規程上の可否。
- カレンダーは「Smartphone」「PC」の2本並行（§7の推奨）でよいか、1本に寄せるか。
- URLはdomainまででよいか、full URLまで取るか。
- 生レコードの保持期間（30日/90日/無期限に近い形で年シャードか）。
- Claude/ChatGPTの現在の契約プラン（APIクレジットが使えるかに関わる。
  ただし基盤はそれに依存しない設計）。
- Unityのバージョン（Editor.logの既定場所がプロジェクト内かどうか）。

## 13. 出典

- ActivityWatch: https://docs.activitywatch.net/en/latest/faq.html ／
  https://docs.activitywatch.net/en/latest/watchers.html ／
  https://activitywatch.net/blog/syncing-your-activitywatch-devices/
- Windows API: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-getlastinputinfo ／
  AppLocker: https://learn.microsoft.com/en-us/windows/security/application-security/application-control/app-control-for-business/applocker/understanding-applocker-rule-behavior
- 拡張: https://developer.chrome.com/docs/extensions/reference/api/tabs ／
  https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle
- Claude Code: https://code.claude.com/docs/en/hooks ／
  https://code.claude.com/docs/en/claude-directory ／
  https://code.claude.com/docs/en/routines
- Cloudflare: https://developers.cloudflare.com/workers/platform/limits/ ／
  https://developers.cloudflare.com/d1/platform/pricing/ ／
  https://developers.cloudflare.com/kv/platform/pricing
- GAS: https://developers.google.com/apps-script/guides/services/quotas
- Calendar API: https://developers.google.com/workspace/calendar/api/guides/quotas ／
  OAuth: https://developers.google.com/identity/protocols/oauth2/web-server
- アルゴリズム: https://docs.activitywatch.net/en/latest/api/python.html ／
  https://help.rescuetime.com/article/245-how-rescuetime-works ／
  https://docs.manictime.com/win-client/settings/tracking ／
  https://meta.wikimedia.org/wiki/Research:Session_analysis ／
  González & Mark, CHI 2004（working spheres）／
  Li, Dey & Forlizzi, CHI 2010（personal informatics 5段階）

## 14. 試作検証と追加事項

ブロック化を試作し、2026-12-12のScreenTime Bridge実データ
（1,101セッション）で検証した。試作: `prototype/block.py`
（テスト付き、ネットワーク・カレンダー書き込みなし）。

### 検証結果

- 既定値（同一アプリ結合10分、寄り道2分未満を畳む）で50ブロック、
  ブロック区間の合計7.0時間。実foregroundは4.6時間。区間（span）と
  実活動時間（active）は別々に保持し、descriptionにactiveを必ず併記する。
  でないと「7時間スマホ」式の誤読を生む。
- 試作初版は短いブロックを直前へ畳む際に距離上限がなく、睡眠中の空白
  （01:39–06:53）をまたいでブロックが伸びた。畳み込み・結合はすべて
  距離上限付きが必須（修正済み、テストで固定）。空白はidle既知／
  画面OFF／不明を区別して記録し、不明な空白は短いものだけ埋める。
- 閾値の感度: 結合5分・寄り道2分で57ブロック、結合10分・寄り道5分で
  35ブロック。スマホ側は既定の原則（10分結合・foreground 10分以上）が正で、
  試作はPC側（連続foreground）の初期値決めに使う。

### 追加事項

1. カバレッジ指標: 「すべて記録」の達成度は記録区間／起床時間で日次に出す。
   分母は睡眠・AFK既知を除いた時間。空白は睡眠／AFK／不明に分類し、
   不明の空白が減ることが完成の定義になる。
2. 死活監視（dead-man switch）: エージェントが静かに死ぬと
   「記録されていないことに気づかない」形で意志力前提に戻る。端末ごとに
   heartbeatを別口で受け、一定時間途絶えたら日次レポートで知らせる。
   記録そのものより先に作る価値がある。
3. ScreenTime Bridgeの接続: 現行はSmartphoneカレンダーへ直接書いている。
   統一ブロック化とカバレッジ計算には生セッションのD1への二重書きが必要。
   既存カレンダーはそのままに、生データだけ相乗りさせるのが最小変更。
4. 時刻の信頼: 端末時計のずれに備え、受信時刻と端末時刻の差を
   レコードに残す。大学PCなど管理外端末では特に。
5. カレンダーの共有範囲: 専用カレンダーは共有しない設定を構築手順に明記する。
   descriptionはアプリ名とactive時間までで、タイトル全文はD1側にのみ
   置く選択肢を既定にする。
6. D1書き込みの保護: heartbeatをそのままレコードにしない。端末側で
   区間化してから送る（変化時のみイベント化）ことで、§6の想定
   （約1万レコード/日）を守る。
7. 複数モニタ・受動活動: foregroundは1つしか取れないので、別モニタの
   動画・通話は「音声再生中／マイク使用中」の受動フラグで補う
   （Win: WASAPIセッション、Mac: マイク使用検知）。
   ロック／アンロックも区間境界として記録する。

## 15. ScreenTime Bridge現行仕様の欠陥

スマホ側の現行仕様は甘い。既知の欠陥として明示する。対処は§16。

1. 日次バッチのみ: 書き込まれるのは前日分まで。当日の利用はカレンダーにも
   KVにも出ない。死活監視もなく、送信が止まっても気づく手段がない
   （FCM repairも不安定）。
2. セッション定義が粗い: 画面OFFで切るだけで、操作中と画面ON放置・
   動画再生を区別できない。idle/AFKの概念がない。画面OFFイベントを
   欠いた区間をまたぐphantom sessionのアーティファクトも残っている。
3. 集計値がずれる: total_screen_msは0時前に画面ONだった分を数え漏らす。
   spanとactiveの区別もなく、ブロック区間が実利用より長く見える
   （§14の検証: 区間7.0時間 vs 実4.6時間）。
4. ブロック化がアプリ内固定: 10分結合・foreground 10分以上がハードコードされ、
   閾値変更は再ビルドが必要。統一パイプラインの外でSmartphoneカレンダーへ
   直接書いているため、カバレッジ計算や他ソースとの突き合わせができない。
5. 生データの置き場が弱い: KVに日次JSONを置くだけで、スキーマ版管理なし、
   横断クエリ不可。過去データはlabelがパッケージ名のまま
   （QUERY_ALL_PACKAGES導入前の分）。
6. 運用が単一端末・手作業前提: 書き込みトークンはAPK内蔵、署名が変わるたび
   再インストールと設定消失が起きてきた。端末交換・故障時の移行手順がない。

## 16. 実装時に必要な修正（ScreenTime Bridge側）

§15の欠陥は実装の中で以下として直す。順序はこの順。

### アプリ（Android）側

1. 生セッションのingest二重書き: 既存KV送信に加え、共通スキーマで
   ingest（Worker→D1）へも送る。移行完了後にKV送信は止める。
2. 当日分の送信: 前日分のみから、数時間ごと＋画面OFFトリガーで当日分も送る。
   当日分は未確定として再送・上書き可能にする。
3. heartbeat死活監視: 定期pingを別口で送り、サーバ側で途絶を検知して
   日次レポートに出す。
4. セッション定義の改善: lock/unlockを区間境界として記録する。
   画面ON放置と操作中の区別は、実装前にAndroid側で取れる信号を確認し、
   可能なら最後の操作からの経過でidle区間を切り分けてactiveから除く。
   そうでなければ、区別できない区間は不明として残し、spanとactiveの差として
   見える形にする（推測で埋めない）。phantom session
   （画面OFF欠落区間をまたぐ）は上限で切る。
5. 集計の修正: total_screen_msの日跨ぎ数え漏れを直す。spanとactiveを分けて送る。
6. ブロック化とカレンダー書き込みの移管: アプリ内のブロック化と
   Smartphoneカレンダー直接書き込みは止める（§17で決定・実施）。
   アプリはサーバーの状態（最終ingest/heartbeat、カバレッジ、
   silent端末）を表示する側に回る。
7. スキーマ版・端末ID・時刻差: レコードに版、端末ID、端末時刻と
   受信時刻の差を持たせる。
8. トークンと署名の運用固定: 端末別書き込みトークンにし、再発行手順を決める。
   固定鍵での上書きインストールが設定を保持するか実機で確認し、
   保持するなら現行運用のまま。そうでなければ、設定を既定値内蔵＋
   再入力不要の形に寄せ、上書きで消えても実害がない構成にする。

### サーバ側

9. ingest＋D1＋ブロック化＋Calendar書き込みの一本化:
   span/active分離、カバレッジ計算、冪等マーカーでの差分書き込み（§17）。
10. 過去データ移行: KVの日次JSONをD1へ移し、labelがパッケージ名の
    過去分は解決表で補う。

### 順序

ingest＋D1 → アプリ二重書き＋heartbeat → サーバ側ブロック化と
Calendar書き込み → アプリ側カレンダー書き込み停止 → セッション定義の改善。

## 付録A. ActivityWatchを採用しない理由

ActivityWatch v0.14.3（2026-11）は成熟している
（window/AFK watcher、ブラウザ拡張、MPL-2.0で無料）が、
カスタムHTTPエンドポイントへのpush機能がない。同期はフォルダ経由
（aw-sync、Syncthing等で自前輸送）のみで、結局「ローカルREST APIを
ポーリングしてWorkerへ転送するforwarder」を全端末分自作することになる。
トレイアプリ＋ローカルサーバー（localhost:5600）＋watcher群の常駐構成と
43〜81MBの配布物は、大学PC（管理者なし）で最も不利な形。

反転条件: ブラウザURLが初日から必須で開発時間が律速なら、
家3台はActivityWatch＋forwarderで速く始め、大学PCだけ自作/無しにして
Worker側スキーマで統一する手はある。

## 17. カレンダー書き込みのサーバー一本化（2026-12-18決定）

カレンダーへ書くのはサーバーだけにする。理由は統一性である。
アプリ側の直接書き込み（1日分を全消し全入れし直す方式）は
再登録が重く、書き込み主体が2つあると管理形態が分からなくなる。
1日1件の要約イベントをカレンダーに置く案も、同じ理由で採らない。

- サーバー側の書き込みは差分方式とする。既存のマーカー付き
  イベントと再計算したブロックを比べ、変わったブロックだけを
  消して入れる。変わらない日は書き込みゼロである。
- どこまで記録されているかは、カレンダーの見た目ではなく
  アプリがサーバーから取得して表示する。取得口は
  `GET /status?device=...` で、認証はその端末の書き込み
  トークンである。返るのは自端末の最終ingest/heartbeat、
  直近日次レポートのカバレッジ、silentな端末名、
  カレンダー書き込みの設定状態だけであり、広い読み取り
  トークンをアプリに持たせない。
- ScreenTime Bridgeはv1.6でカレンダー書き込みとそのUI・権限を
  外し、上記の状態表示を持つ。KV送信・ingest二重書き・
  heartbeat・FCM repairは従来どおりである。

## 18. スマホの詳細層はメディアセッション（2026-12-18決定）

スマホのブラウザ詳細（YouTube等）は、ブラウザ拡張のストア掲載では
なく、ScreenTime Bridgeのメディアセッション記録で担う。Edge
Add-ons掲載は、開発者住所の公開可能性を理由に採らなかった
（提出パケットは用意済みで保留）。

- Androidが他アプリのメディアセッションを開くのは、システム権限
  MEDIA_CONTENT_CONTROLか、有効化された通知リスナーだけである。
  ScreenTime Bridgeは通知リスナーとして登録するが、通知の内容は
  読まない。許可はシステム設定で一回だけ与える。
- 記録はイベント駆動である。再生開始・タイトル変更・停止の
  コールバックだけで区間化し、ポーリングしない。送信は既存の
  ingest送信周期に相乗りし、再生中区間は当日分と同じく未確定
  として再送され、サーバー側upsertで終了時刻が延びる。
- レコードは詳細層である。appは再生アプリ名、titleは再生
  タイトル、passive、meta.sourceは"media-session"。同じアプリの
  foregroundブロックに重なり、カレンダーではブロック名に
  タイトルが出る（Claude Codeのプロンプト先頭と同じ扱い）。

## 19. カレンダーは意味区分でまとめる（2026-12-18決定）

カレンダーが細かすぎるという指摘により、1アプリ1ブロックの原則は
カレンダー表示については置き換える。記録とブロック化の内部単位は
従来どおりであり、表示の単位だけが変わる。

- 意味カテゴリ層: app/domain/title/projectを活動カテゴリ
  （開発、AI対話、調査・閲覧、動画視聴、音楽、
  コミュニケーション、事務・メール、学習、買い物、ゲーム、
  生活、その他）に写す。規則はデータ駆動であり、
  worker/blocks.jsのDEFAULT_RULESで編集できる。メディアセッション
  記録のある区間は動画視聴である。
- 同カテゴリの隣接ブロックは、間隔20分以内で1件に統合する。
  同カテゴリに挟まれた5分未満の別カテゴリ区間は寄り道として
  吸収する。AFK・睡眠・画面OFFの区間は跨がない。
- タイトルは「カテゴリ：詳細」とする。詳細はプロジェクト名、
  動画タイトル、プロンプト先頭、ドメインの順で最も意味のある
  ものを選ぶ。アプリ名はタイトルに出さず、説明文に構成要素を
  時刻付きで列挙する。
- カテゴリごとにGoogle CalendarのcolorIdを割り当て、睡眠等の
  他カレンダーと色で区別する。対応はworker/calendar.jsの
  CATEGORY_COLORSに置く。
- LLMは夜間経路に入れない。分類と統合は決定的処理である。

## 20. 分割区分は生活の単位で決める（2026-12-18）

12-17/18の実記録を見ると、プリセットカテゴリは生活に合っていなかった。
昼はSlack・Docs・Edge・Museが交互に現れる一つの作業圏であり、
カテゴリ境界は生活の境界ではない。Gmailやバス時刻の短い確認は
「事務」や「生活」ではなく確認・移動の節目である。BumbleがSlackに
吸収されるのは誤りで、私的連絡は境界である。自作アプリは未分類でなく
制作・検証である。

- 区分: 制作・作業／相談・対話／調べもの／動画視聴／音楽／
  研究室・連絡／私的連絡／確認・手続き／移動／生活リズム／学習／
  買い物／ゲーム／その他。
- 作業圏統合: 制作・対話・調べもの・研究室連絡・確認・学習が
  15分以内の間隔で交互に現れ、少なくとも一方が10分未満の
  挟み込みである場合、一つのブロックにまとめる。カテゴリは
  実利用時間で支配的なもの。構成要素は説明文に残す。
- 境界: 私的連絡・動画視聴・移動・生活リズムは作業圏に吸収しない。
- Edge前景5分以上は意図的操作として独立ブロックを保つ（§19の
  統合・吸収・畳み込みの対象外）。5分未満は従来通り。
- Android側の強制割り込み（System UI、権限ダイアログ、インストーラ、
  選択画面等）は前景として記録しない。時間はhome空白として扱う。
  スマホ前景は10秒以上続いたものだけをブロックにする。
- 制作は広すぎるため目的で分ける: Mitama／卒論・研究／自作ツール／
  授業・課題／Unity／文書。project・タイトルの信号で判定し、
  タイトルに具体的な仕事名を出す。

## 21. 区分は使わない（2026-12-18決定、§19・§20を差し戻し）

意味区分による統合と「カテゴリ：詳細」タイトルは、生活に則さず
広すぎる区分になるため取りやめる。ブロックはアプリ単位に戻し、
タイトルはアプリ名（Claude Codeはプロンプト先頭、メディア再生は
再生タイトルを添える）。色はアプリごとに割り当て、睡眠等と
区別する。前景10秒未満とAndroidのシステム割り込み（System UI、
権限、Google Play services等）は前景として記録しない。Edge前景
5分以上は意図的操作として独立ブロックを保つ。アプリが重なる
場合は実利用時間の長い支配的な方をブロックとし、弱い方は説明の
寄り道に残す。ただし弱くても重要なもの（メディアタイトル、
Claudeプロンプト、メッセージ・通話・支払い・確認の信号）は
タイトルの詳細として上に書く。

## Claude Code log quality POOGI (2026-12-18, iteration 1)

Measure with `scripts/claude_log_quality.py` (titled %, trivial
titles, prompt points vs intervals, duplicates, hook/harvest
overlap). Baseline mac-home: hook n=13 titled 23%, harvest n=101
titled 98% but 12 trivial titles (/exit, !build.sh, /login...),
exact duplicates 0, hook intervals all overlap harvest.

Constraint: title quality was enforced only at capture, so
historical trivial titles leaked into calendar titles and could
only be fixed by re-harvest. Fix: presentation-side trivial
filter in worker/blocks.js (normalizeRecord) mirroring ingest
backfill; old records display cleanly with no re-harvest.
Next constraint candidates: hook/harvest duplicate prompt points,
untitled hook intervals from pre-title hook versions.

Claude Code records carry meta.context (cwd, substantive prompt heads capped 12, file basenames capped 20, exclude_patterns applied) so another agent can write a daily report from records alone: when/how long is block time + active, who is device/agent, what is cwd/project + prompts + files. Tool names and commands are not captured or displayed (removed 2026-12-18; legacy stored values are dropped at presentation and stripped on re-ingest merge). Calendar description shows the context, title stays app + first substantive prompt. Re-harvest backfills/merges context.

## Raw-leaning architecture (2026-12-18)

The owner approved: send near-raw signals, decide server-side, while
judgement is still moving. ScreenTime Bridge v2.1 sends
kind="event" point records (activity resumed/paused/stopped,
screen interactive/non-interactive, keyguard shown/hidden, user
interaction, notification seen, foreground-service start/stop,
device shutdown/startup; package + label + timestamp only, no
content) instead of pre-judged foreground/gap/background
intervals. Media-session title intervals remain the detail layer.
The Worker sessionizes events in blocks.js (single-current
foreground, screen-off/keyguard/shutdown cuts, startup closes at
last prior event, interaction evidence -> input_active), so
judgement changes apply to stored history without an app update.

Backward compatibility: interval records from older app versions
and other sources still work; when a source sends events, its
legacy judged intervals are superseded (media detail kept) to
avoid double counting on transition days. Battery: same send
cycle, no polling; payload grows from ~1.1k sessions/day to a few
thousand point events/day, batched at 500/request. Retention:
raw event records prune after 180 days in the nightly job
(RAW_EVENT_RETENTION_DAYS overrides); interval records, blocks
and reports are kept.

## 4-calendar paradigm (2026-12-19)

The owner: balance between aimless and purposeful smartphone use,
without fine detail. At most four calendars: スマホ利用 (long
generic bars, detail timeline in description), 適切な利用
(appropriate highlighted), 不適切な利用 (inappropriate marked),
PC. Each is a separate calendar so visibility toggles per
purpose. Classification stays simple: per app/genre 3-choice
適切/観察/減らしたい plus duration threshold only for
decrease/genre (video >60min, game >20min, aimless generic
>120min defaults, adjustable in ScreenTime Bridge persona
editor). Genre is an attribute from Android
ApplicationInfo.category (meta.genre, app v2.3), used for
classification/aggregation, never a display category;
interaction count does not imply purpose (games interact
constantly), so it is not a classification input. Appropriate
defaults: calendar/scheduling, messaging <=60min, docs/idea
inventory, input/learning (productivity genre). Bumble is not
decrease and Muse is not appropriate-by-list in the owner's
preset; lists are the owner's, changeable quickly from the
phone because they change quickly.

## Revert to per-item + cluster colour (2026-12-19)

The owner: persona/4-calendar duplication reverted. Competitors keep
one timeline; judgement is colour/score, intervention separate.
Phone blocks are per-item (per app), active >=3min (media-title
exempt), single smartphone timeline + PC. Four clusters are a
colour attribute only: Internet Browsing / Social・Work /
Personal (LINE, Bumble) / Economy. Simulation on 2026-12-17/18
vs 15-minute dominant slices: per-item >=3min 15/21 blocks,
93-95% active coverage; cluster-merged 11/16; 15min slices
11/17 after merging same-app neighbours but cut at clock
boundaries, inflate spans to 15min, and hide short important
items (Gmail/LINE/Calendar checks). Literature agrees: sessions
are unlock-to-lock sequences and app episodes (van Berkel et al.
CHI 2016; Zhu et al. 2018; Parry et al. primer), while 15-minute
slots are a human-diary standardisation device (Japanese time-use
surveys), not a natural boundary when exact logs exist.

## Pattern detection: round-trips, parallel media, short exchanges (2026-12-19)

Cluster colour stays; three patterns are detected server-side on
the heartbeat sequence, before same-app merging and noise drop
erase the alternation:

- Round-trip episode: rapid A-B-A / A-B-A-B alternation between
  exactly two foreground apps (each segment <=3min, gaps <=90s,
  span <=20min, >=4 segments or a single quick return with the
  middle <=1min, total active >=2min) becomes one block titled
  "A ⇄ B" with switch count in the description, split from its
  surroundings; constituents stay as the chronological timeline.
  Same-series pairs stay series blocks; work/personal
  communication never merges (Slack ⇄ LINE stays separate).
- Parallel media: a media-session segment overlapping a
  different foreground app attaches as parallel_media with the
  exact overlap range; title marks 並行 only when overlap
  >=1min (a 12s clip must not hijack a 20min block), description
  always carries 並行再生 with times. Foreground video keeps its
  own "App: title" block. Other passive detail folded into a
  block is flagged （並行） in the timeline.
- Short communication exception: a messaging exchange (LINE
  etc.) finishes in ~30s, under the 3min phone threshold.
  A 10s-3min messaging segment with >=5 actions, or >=3 actions
  at >=6/min density, is kept as its own block. Actions =
  user-interaction + notification-seen + in-app transitions
  (counted in sessionizeEvents) + heartbeat fragments as the
  legacy proxy (rapid unlock-reply-lock). Document apps
  (Drive/Docs/Gmail) are not messaging and get no exception.

## 日の境界・メモ・遅れて届く記録（2026-12-28）

本番のカレンダーを見て直した点と、その判断。

- 日付をまたぐブロックは0時で分ける。以前は前日と当日の両方に全長
  で書かれ、同じ予定が2件並んでいた（23:41–00:07など）。
- 前夜から続く画面OFFは、翌日の既知の空白として引き継ぐ。
- 予定の枠は題名の時刻と一致させる。どちらも秒を切り捨てる。
- 同じ再生の途切れが5分以内なら、説明では1行にする。
- メモは消さない。ブロックが動けば一緒に移し、統合されれば追記し、
  行き先がなければ予定ごと残す。
- 除外に一致した区間は中身を捨てて時間だけ残す。除外リストが壊れて
  いるときは保存しない。
- 確定後に届いた記録は、12:30と12:45の実行が7日前まで拾い直す。
- idempotency_keyは端末ごとに閉じる。他端末の記録は上書きできない。
- 外出と予定場所からの離席は、端末の利用時間に数えない。

## Androidエージェントを作り直す（2026-12-28）

ScreenTime Bridgeのソースが見つからず、電池と画面にも不満があったため、
`agent-android/` をゼロから作った。レコードのsourceは互換のため
`screentime-bridge` のままである。

- 履歴の保管はAndroidに任せ、アプリは前回送信分の続きだけを約3時間おきに
  読む。常駐サービス、ポーリング、WakeLockは持たない。遅れて届いた分は
  12:30と12:45の実行が拾うので、頻繁に送る必要がない。
- 判定はサーバーに置いたまま。アプリの画面は同じイベントから前景の規則
  だけを使って描くので、カレンダーと数分ずれることがある。
- 流したまま眠った再生も、スマホを使っていた時間に数える（所有者の判断）。

## 場所と日報（2026-12-28）

家を出たら外出、目的地に着いたらそこまでを移動、家の範囲に入ったら帰宅、
という所有者の決まりを実装した。

- 端末は「場所に居る」「移動中」の2状態だけを持ち、出入りの時刻と場所の名前を
  点の記録（source `place`）で送る。区間への組み立てはWorkerが行う。
  外出中と移動は同じアプリ名「移動」にし、着いたあとに同じ予定を書き換える。
- 家に居る時間は予定にしない。滞在と移動は、端末の利用時間にも記録率にも
  数えない。スマホの1列表示からも外し、利用の予定で短く切られないようにした。
- 日報は端末の中だけで組み立てる。書式は所有者が使っているもの（`HHMM 内容`、
  【思ったこと・感じたこと】、【質問など】）に合わせた。機械が拾った事実は
  薄く、本人の言葉は濃く描く。
- ひとことはsource `note` としてWorkerにも残すが、予定は作らない。
- カレンダーへの反映は1日2回では遅く、記録が届いていないように見えた。毎時20分に、
  新しい記録が届いているときだけその日の分を書く（2026-12-28）。
- 日報に使うカレンダーは所有者が選ぶ。初期値はカレンダーアプリで
  表示しているものと、睡眠・PCの記録が入ったもの。
- 日報の画面はそのまま原稿にする。行の修正・削除・追加はキーボードだけで行い、
  入力欄や種類の選択、ダイアログは置かない。直した行は端末の `edits` に残り、
  元の記録もカレンダーも変えない。場所の名前だけを直したときは場所の改名とみなす。
- 予定はGoogle Calendar APIから読む（2026-12-28）。スマホの中の写しは、同期がオンでも
  空のことがあった。認証は書き込みと同じものを使い、Workerの `POST /calendar` が
  その場で読んで返し、保存しない。読めるのはスマホのトークンだけ。scopeの都合で
  持ち主でないカレンダーは読めず、そこだけスマホの写しを使う。
- Claude Codeは、日報では作業のまとまりごとに1行にする。同じ作業が続くあいだは1行、
  作業が変わるか1時間以上空いたら次の行。題名の指示文は出さない。1日1行の合計では
  いつ何をしていたかが消えた。カレンダーの予定はそのまま。
- 機械が拾った行も、初めて読む人に通じる文にする（2026-12-28）。フォルダ名は所有者が
  一度付けた名前（端末の `projects`）に置き換え、アプリ名は「していたこと」に言い換える
  （`Doing.kt`）。知らないアプリは名前を出さず、合計にだけ入れる。人に見せる文章に、
  見せるつもりのないアプリ名が載るのを防ぐため。日本語でない結果も載せない。
- 共有ドキュメントとの行き来（2026-12-28）。許可は選んだ1ファイルだけ（`drive.file` と
  Google Picker）。Workerはクライアントの秘密を持つので鍵の受け渡しだけをし、許可は
  Workerだけが開けられる形に暗号化してスマホに置く。ブラウザからは、アプリがその間だけ
  開く 127.0.0.1 のポートへ戻る（Desktop型のクライアントの方式。URIの登録が要らない）。本文はスマホとGoogleの間だけを通る。
  Workerで組み立てる案は、1MBの読み取りで計算時間の枠を超えるためやめた。
  - 出すのは画面に見えている内容だけ。押した時に読み直し、違っていたら出さずに見せ直す。
    書き込みは `requiredRevisionId` で、読んだ後に誰かが書いた文書を断る。
  - 前回出した文と一致する段落だけを変える。人が直した行、消した行は相手のものとし、
    取り込むとアプリの行がそれに合わせて変わる。
  - 数日で端末から消える記録（アプリの利用、歩数）が無くなっても、出した行は消さない。
  - 通話の相手と、観た・聴いた題名は、チェックを付けるまで出さない。
- Claude Codeの行には、最後の返答の最初の1文（60字まで）を結果として添える。
  AIに日報を書かせず、すでに書いた返答からhookが拾うので、トークンも人の手間も
  増えない。返答のほかの部分は記録しない。
- クラウドのClaude Codeにはhookを入れず、pushされたコミットから読む。環境ごとの
  設定が要らず、件名がそのまま結果になる。1時間以内に続くコミットの間だけを
  作業時間とし、コミットにならなかった作業は推測しない。
