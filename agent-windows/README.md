# activity-agent（Windows）

活動ロギング基盤（`../DESIGN.md`）の Windows エージェント v1 です。
フォアグラウンドのアプリとウィンドウタイトル、無入力時間（idle）、
ロック状態を数秒ごとに観測し、変化したときだけ区間レコード化して、
ローカルキュー経由で ingest エンドポイントへバッチ送信します。

- 単一の静的 exe。管理者権限不要。標準ライブラリのみ（cgo・外部モジュールなし）。
- 記録するのは exe 名・ウィンドウタイトル・idle・ロック状態だけです。
  キーストローク、スクリーンショット、ページ本文、フォーム入力は記録しません（設計書 §9）。
  ブラウザの URL は記録しません（タイトルのみ。URL は将来のブラウザ拡張の担当です）。

## セットアップ（PC ごと）

対象は家 Windows（`win-home`）、個人ラップトップ（`win-laptop`）、
大学 Windows（`win-university`）です。PC ごとに同じ手順を繰り返します。

1. フォルダを作り、`activity-agent.exe` と `config.example.json` をコピーします。
   例: `C:\Users\<ユーザー名>\activity-log\`
   （書き込み可能な場所ならどこでも構いません。`Program Files` は管理者が要るので避けてください。）
2. `config.example.json` を同じフォルダに `config.json` という名前でコピーし、編集します。

   ```json
   {"device": "win-home", "endpoint": "https://activity.example.workers.dev", "token": "REPLACE_WITH_DEVICE_TOKEN", "poll_seconds": 3, "exclude": ["1Password", "example-private-title"]}
   ```

   - `device`: その PC の ID。`win-home` / `win-laptop` / `win-university` のいずれか。
   - `endpoint`: ingest Worker のベース URL（パスなし）。レコードは `{endpoint}/ingest`、
     死活確認は `{endpoint}/heartbeat` へ送られます。
   - `token`: その端末専用の書き込みトークン。端末ごとに別のトークンにしてください（設計書 §9）。
     トークンはログにも出力されません。`config.json` は絶対にコミットしないでください
     （`.gitignore` 済みです）。
   - `poll_seconds`: 観測間隔。既定 3 秒。
   - `exclude`: 記録したくない exe 名・タイトルの部分文字列（大文字小文字は区別しません）。
     一致した区間は `app:"excluded"`、タイトル空で記録されます。時間の存在だけが残り、
     何のアプリ・タイトルだったかは残りません。カバレッジ計算（設計書 §14-1）を
     正直に保つための仕様です。
3. `activity-agent.exe` をダブルクリックして起動します。コンソールウィンドウは出ません
   （GUI サブシステムでビルドしています）。設定に誤りがある場合だけメッセージボックスで知らせます。
4. 自動起動を登録します。PowerShell かコマンドプロンプトで、そのフォルダから:

   ```powershell
   .\activity-agent.exe -install-autostart
   ```

   `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` に `ActivityAgent` が登録され、
   次回ログオンから自動で起動します。解除は `.\activity-agent.exe -uninstall-autostart` です。
   exe を移動したら、移動先で `-install-autostart` を再実行してください（登録パスが古いままになります）。

二重起動はミューテックスで防いでいます。自動起動済みの状態でダブルクリックしても、
2 つ目は静かに終了します。

### SmartScreen について

この exe は未署名です。ブラウザやメール経由でダウンロードしたコピーを初めて実行すると、
SmartScreen が「WindowsによってPCが保護されました」と表示することがあります。
その場合は「詳細情報」→「実行」を選んでください。USB メモリやローカルコピーで配置した場合は
通常表示されません。ダウンロードしたファイルの場合は、右クリック→「プロパティ」→
「許可する」にチェックを入れてから実行する方法もあります。

### 大学 PC について

大学 PC では、まず利用規程上、個人のロギングソフトを入れてよいか確認してください（設計書 §4、§9）。
AppLocker / WDAC が有効だとユーザー領域の exe が実行できないことがあります。
プロファイルがログオンごとに消える環境では自動起動もキューも残りません。その場合は
`config.json` の `queue_dir` を永続する場所（例: 個人ドライブ）に指定するか、
ブラウザ拡張＋履歴回収のみの構成（設計書 §4 の優先順位 2・3）に切り替えてください。

## 動作確認

1. ログ: `%LOCALAPPDATA%\activity-log\agent.log` に起動・送信・失敗が記録されます
   （`queue_dir` を指定した場合はその中）。起動直後に heartbeat を 1 回送るので、
   設定が合っていればエラー行が出ません。
2. キュー: `%LOCALAPPDATA%\activity-log\queue.jsonl` が未送信レコードです。
   アプリを切り替えて 5 分ほど待つか、エージェントを再起動すると送信され、
   成功すればキューから消えます。送信間隔は既定 5 分です。
3. サーバー側: ingest Worker の `/health/devices`（死活監視、設計書 §14-2）で
   その `device` の最終 heartbeat が更新されていることを確認してください。
   heartbeat は起動時と以降 15 分ごとに送られます。

止めたいときはタスクマネージャーで `activity-agent.exe` を終了してください。
未送信レコードはキューに残り、次回起動時に送られます。

## 記録の仕様（要点）

- 3 秒ごとに `GetForegroundWindow` + `GetWindowTextW` + プロセスイメージ名
  （`QueryFullProcessImageNameW`）+ `GetLastInputInfo` を読みます。
  アプリかタイトルが変わったときだけ区間を閉じてレコード化します（設計書 §14-6）。
- ただし 5 分以上続く区間は 5 分ごとに分割してレコード化します
  （`max_interval_seconds`、-1 で無効）。サーバー側の heartbeat 結合（設計書 §7）で
  再び 1 区間になります。クラッシュ・電源断・ログオフで失われる範囲を
  最大 5 分に抑えるためです。レコード増は最大で約 200 件/日です。
- 無入力 5 分（`afk_seconds`）で `kind:"afk"` になります。foreground 区間は
  最後の入力時刻まで遡って閉じられます（設計書 §7 の遡及トリム）。
  入力が再開すると afk 区間が閉じます。
- ロック画面は入力デスクトップ名（`Default` 以外、通常 `Winlogon`）で検出します。
  WTS セッション通知はウィンドウとメッセージループが必要になるため使っていません。
  UAC の同意画面も同じデスクトップなので、その間は afk として記録されます。
- スリープ等で観測が 90 秒以上途切れたら、区間は最後の観測時点で閉じられます。
  途切れた間は「不明な空白」として残り、foreground とも afk とも主張しません（設計書 §14-1）。
- `input_active` は、その区間の観測のうち 1 回でも idle が 60 秒未満なら `true` です。
- 管理者権限で動いているアプリがフォアグラウンドの場合、プロセス名が取れないことがあります。
  その場合は `app:"class:<ウィンドウクラス名>"` として記録されます（タイトルは記録され、
  除外リストも適用されます）。
- 送信失敗時はキューに残し、1 分→2 分→4 分…最大 30 分の間隔で再試行します。
  トークン誤り等の 4xx でもキューは捨てません。設定を直せば滞留分がそのまま送られます。
  キュー上限は既定 50,000 行（`queue_max_lines`）で、超えたら古いものから捨ててログに残します。
- レコード形式は設計書 §3 の共通スキーマです。`source:"pc-agent"`、
  `idempotency_key` は `{device}:{開始時刻ISO8601}:{app}`（afk は末尾が `afk`）。

## 設定項目

必須は `device` / `endpoint` / `token` のみです。未知の項目があると起動時にエラーになります
（タイプミスの検出のため）。

| 項目 | 既定 | 意味 |
|---|---|---|
| `device` | （必須） | 端末 ID |
| `endpoint` | （必須） | ingest Worker のベース URL |
| `token` | （必須） | 端末別書き込みトークン |
| `poll_seconds` | 3 | 観測間隔（1〜60） |
| `exclude` | [] | 除外する部分文字列（exe 名・タイトル） |
| `flush_seconds` | 300 | 送信間隔 |
| `heartbeat_seconds` | 900 | 死活確認の間隔 |
| `afk_seconds` | 300 | 無入力で afk になるまでの秒数 |
| `max_interval_seconds` | 300 | 区間分割の上限。-1 で分割なし |
| `queue_max_lines` | 50000 | キュー上限行数 |
| `queue_dir` | `%LOCALAPPDATA%\activity-log` | キューとログの置き場所 |

## プライバシー

- 送るもの: 端末 ID、exe 名、ウィンドウタイトル、区間の開始・終了、idle 由来の
  `input_active`、ロック/無入力の別（afk の `meta.reason`）。
- 送らないもの: キーストローク、スクリーンショット、ページ本文、URL、フォーム入力。
- 除外リストに一致した区間はアプリ名もタイトルも送られません。
- トークンは端末別・書き込み専用を前提にしています。漏れても被害は偽データ注入までで、
  履歴は読めません（設計書 §9）。失効はサーバー側 secret の差し替えのみです。
- ウィンドウタイトル自体が機微情報です。保存先は本人の Cloudflare（D1）と
  本人の Google Calendar のみにしてください（設計書 §9、§14-5）。

## 開発（ビルドとテスト）

Go 標準ライブラリのみです。純ロジック（区間化・キュー・設定・送信）は OS 非依存で
Linux/macOS でもテストでき、Win32 層は `platform_windows.go`（ビルドタグ `windows`）に
分離しています。非 Windows 用スタブは `platform_other.go` です。

```sh
# テスト（純ロジック。Linux/macOS/Windows どれでも）
go test ./... -count=1

# 静的チェック（Windows 向けコードも含めて）
go vet ./...
GOOS=windows GOARCH=amd64 go vet ./...

# ビルド（Windows amd64、コンソールなし・シンボル除去）
GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "-s -w -H=windowsgui" -o activity-agent.exe .

# ビルド（Windows arm64）
GOOS=windows GOARCH=arm64 go build -trimpath -ldflags "-s -w -H=windowsgui" -o activity-agent-arm64.exe .
```

コードのコメントと命名は Google Go Style Guide に従い、同ガイドが Go の慣習に
委ねる部分（パッケージコメント、exported 識別子のドキュメント、MixedCaps 等）は
その慣習に従っています。

## 未検証事項

この v1 は Linux 上でクロスコンパイルと純ロジックの単体テストまで確認済みで、
実 Windows での動作は未検証です。最初の 1 台で次を確認してください。

- フォアグラウンドの exe 名・タイトルが実際に取れること（特に日本語タイトル）。
- ロック／アンロックで afk 区間が切れること。UAC 画面での挙動。
- 管理者権限アプリ（例: 管理者として起動したターミナル）が `class:` 形式になること。
- `-install-autostart` 後に再ログオンで起動すること。SmartScreen の表示有無。
- スリープ復帰後に区間が空白を挟んで再開すること。
