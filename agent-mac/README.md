# activity-agent（macOS）

活動ロギング基盤（`../DESIGN.md` §4、§5、§11手順6）のMacエージェントです。
Windows版と同じ記録形式・同じconfig形式で、最前面のアプリとウィンドウ
タイトル、無入力時間（idle）、ロック状態を数秒ごとに観測し、変化した
ときだけ区間レコード化して、ローカルキュー経由でingestへバッチ送信します。

- 記録するのはアプリ名・ウィンドウタイトル・idle・ロック状態だけです。
  キーストローク、スクリーンショット、ページ本文、URLは記録しません（§9）。
- ウィンドウタイトルにはAccessibility許可が1つ必要です。許可がなくても
  アプリ名だけの記録は動きます（タイトルは空になります）。
- このソースはLinux上ではコンパイルできません。ビルドはMac上で行います。
  純ロジック（区間化・設定・キュー）はテスト分離済みです。

## セットアップ（Mac上で）

前提: XcodeかCommand Line Tools（`swift --version`が通ること）。

1. このフォルダをMacへコピーし、ビルドします。

   ```sh
   cd agent-mac
   ./build.sh        # ./activity-agent ができる
   swift test        # 純ロジックのテスト
   ```

2. 配置フォルダを作り、バイナリと設定を置きます。

   ```sh
   mkdir -p ~/activity-log
   cp activity-agent ~/activity-log/
   cp config.example.json ~/activity-log/config.json
   ```

   `~/activity-log/config.json`を編集します。`device`は`mac-home`、
   `endpoint`はingest WorkerのベースURL、`token`はこの端末専用の
   書き込みトークン（端末ごとに別。ログには出ません。コミット禁止）。
   `exclude`に一致した区間は`app:"excluded"`で時間だけ残ります。

3. まず手で起動して確認します。

   ```sh
   ~/activity-log/activity-agent ~/activity-log/config.json
   ```

   初回はAccessibility許可のダイアログが出ます。「システム設定 >
   プライバシーとセキュリティ > アクセシビリティ」で`activity-agent`を
   許可してください。許可前でもアプリ名の記録は始まります。
   ログは`~/Library/Application Support/activity-log/agent.log`、
   未送信キューは同フォルダの`queue.jsonl`です。Ctrl-Cで止めます。

   注意: バイナリを再ビルドして差し替えると、署名が変わって
   Accessibility許可が剥がれることがあります（設計書§4）。
   その場合は同画面で一度オフ→オンし直してください。

4. 自動起動（launchd）を登録します。

   ```sh
   # plist内の /Users/YOURNAME を自分のホームに書き換えてから:
   cp io.github.fialuxe.activity-agent.plist ~/Library/LaunchAgents/
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/io.github.fialuxe.activity-agent.plist
   ```

   止めるときは
   `launchctl bootout gui/$(id -u)/io.github.fialuxe.activity-agent` です。
   `KeepAlive`が付いているので、クラッシュしても再起動します。

## 動作確認

1. `agent.log`に`started device=mac-home`が出て、heartbeat失敗の行が
   出ないこと（起動直後に1回、以降15分ごと）。
2. アプリを切り替えて5分ほど待つと送信され、`queue.jsonl`が空になること。
3. サーバー側`/health/devices`で`mac-home`の最終heartbeatが
   更新されていること。

## 記録の仕様（要点、Windows版と同一）

- 3秒ごとに観測し、アプリかタイトルが変わったときだけ区間を閉じます（§14-6）。
- 5分以上続く区間は5分ごとに分割送信し、サーバー側で再結合します。
- 無入力5分で`kind:"afk"`。foreground区間は最後の入力まで遡って閉じます。
- ロック中は`kind:"afk"`、`meta.reason:"lock"`。
- スリープ等で観測が90秒以上途切れたら区間は最後の観測で閉じ、
  間は不明な空白として残ります（§14-1）。
- 送信失敗時はキューに残して再試行します。4xxでもキューは捨てません。

## 未検証事項

実Macでの動作は未検証です。最初の1台で次を確認してください。

- `swift build`が通り、タイトルが実際に取れること（特に日本語タイトル）。
- Accessibility許可の付与と、再ビルド時の許可の剥がれ方。
- ロック／スリープ復帰で区間が切れること。
- launchd登録後に再ログインで起動すること。
