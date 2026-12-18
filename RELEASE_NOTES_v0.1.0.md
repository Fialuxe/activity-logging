# v0.1.0 — First release

Your whole day, recorded — without willpower. Activity Logging collects
what you did on your phone and computers automatically and writes it as
blocks on your own Google Calendar. Data lives in your own Cloudflare
and Google accounts; see [README](https://github.com/Fialuxe/activity-logging/blob/main/README.md)
and [PRIVACY](https://github.com/Fialuxe/activity-logging/blob/main/PRIVACY.md).

## Assets

- `browser-extension.zip` — Chromium (Chrome / Edge) extension
- `claude-hooks.zip` — Claude Code hooks
- `agent-mac.zip` — macOS agent (build from source)

## Install

### Browser extension (Chrome / Edge)

1. Download `browser-extension.zip` and unzip it.
2. Open `chrome://extensions` (or `edge://extensions`) and turn on
   Developer mode.
3. Click "Load unpacked" and select the unzipped `browser-extension`
   folder.
4. Open the extension options and set your device ID and that device's
   write token, then save.

### macOS agent

1. Download `agent-mac.zip` and unzip it.
2. Run `./build.sh` in the `agent-mac` folder.
3. Follow `agent-mac/README.md` to place the binary and config, grant
   Accessibility permission, and register the launchd job.

### Claude Code hooks

1. Download `claude-hooks.zip` and unzip it.
2. Follow `claude-hooks/README.md`: copy the two `.py` files to
   `~/.activity-log/`, create the config with your device ID and token,
   and merge the settings snippet into `~/.claude/settings.json`.

### Windows agent / Android

The Windows agent source is in `agent-windows/` in the repository
(single Go executable). The Android companion is ScreenTime Bridge,
distributed separately; it dual-writes phone sessions to the same
server.

---

# v0.1.0 — 初回リリース

1日すべてが、記録されている。意志力なしで。Activity Loggingは、
スマホとパソコンで何をしていたかを自動で集め、自分のGoogle
カレンダーにブロックとして書きます。データは自分のCloudflareと
Googleアカウントの中にあります。詳細は
[README.ja](https://github.com/Fialuxe/activity-logging/blob/main/README.ja.md)と
[PRIVACY.ja](https://github.com/Fialuxe/activity-logging/blob/main/PRIVACY.ja.md)を
参照してください。

## アセット

- `browser-extension.zip` — Chromium（Chrome / Edge）拡張
- `claude-hooks.zip` — Claude Code hooks
- `agent-mac.zip` — macOSエージェント（ソースからビルド）

## インストール

### ブラウザ拡張（Chrome / Edge）

1. `browser-extension.zip`をダウンロードして展開します。
2. `chrome://extensions`（または`edge://extensions`）を開き、
   デベロッパーモードをオンにします。
3. 「パッケージ化されていない拡張機能を読み込む」で、展開した
   `browser-extension`フォルダを選びます。
4. 拡張のオプションでデバイスIDとその端末の書き込みトークンを
   設定して保存します。

### macOSエージェント

1. `agent-mac.zip`をダウンロードして展開します。
2. `agent-mac`フォルダで`./build.sh`を実行します。
3. `agent-mac/README.md`に従って配置し、Accessibility許可を与え、
   launchdに登録します。

### Claude Code hooks

1. `claude-hooks.zip`をダウンロードして展開します。
2. `claude-hooks/README.md`に従います。`.py`ファイル2つを
   `~/.activity-log/`に置き、デバイスIDとトークンのconfigを作り、
   settingsスニペットを`~/.claude/settings.json`にマージします。

### Windowsエージェント / Android

Windowsエージェントのソースはリポジトリの`agent-windows/`に
あります（Goの単一実行ファイル）。Android側はScreenTime Bridgeで、
別途配布しています。スマホのセッションを同じサーバーに送ります。
