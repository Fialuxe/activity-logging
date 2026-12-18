# ブロック化試作

`block.py`: 記録レコード列 → カレンダーブロック＋カバレッジ。決定的コードのみ。
`test_block.py`: 合成PC日（Unity→Amazon寄り道1分→Unity、Slack、ノイズ、空白）で検証。

実データ検証（2026-12-12、ScreenTime Bridge、1,101セッション）:
既定値で50ブロック、区間合計7.0h、実foreground 4.6h。
結論と設計への反映は DESIGN.md §14。
