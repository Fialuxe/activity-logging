# ブロック化試作（参照用）

Workerのブロック化（`worker/blocks.js`）を設計する前に作った試作です。
本番では使っておらず、設計判断の記録として残しています。

- `block.py`: 記録レコード列 → カレンダーブロック＋カバレッジ。
  決定的コードのみ（ネットワーク・カレンダー書き込みなし）。
- `test_block.py`: 合成PC日（エディタ→1分の寄り道→エディタ、チャット、
  ノイズ、空白、ドキュメント）で検証。

```sh
cd prototype
python3 -m unittest test_block
```

実データ検証（2026-12-12、ScreenTime Bridge、1,101セッション）:
既定値で50ブロック、区間合計7.0h、実foreground 4.6h。
結論と設計への反映は DESIGN.md §14。
