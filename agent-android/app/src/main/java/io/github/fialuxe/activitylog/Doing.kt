// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

/**
 * What a person does in an app, in words anybody understands. Null when
 * the app is not known: the diary then leaves its name out rather than
 * show a reader something private or meaningless.
 */
fun doingIn(app: String): String? = DOINGS.firstOrNull { (pattern, _) -> pattern.containsMatchIn(app) }?.second

// First match wins: "Google Docs" is writing, "Google" is looking things up.
private val DOINGS = listOf(
    """game|ゲーム|勉強より|steam""" to "ゲーム",
    """claude|chatgpt|gemini|copilot|perplexity|^muse$""" to "AIとの会話",
    """scan""" to "書類のスキャン",
    """\bdocs\b|\bword\b|notion|obsidian|\bnotes\b|\bkeep\b|ドキュメント|メモ""" to "書きもの",
    """zoom|\bmeet\b""" to "オンライン通話",
    """slack|gmail|outlook|\bmail\b|メール|\bline\b|discord|teams|chatwork|messenger|messages|メッセージ""" to "連絡",
    """calendar|カレンダー""" to "予定の確認",
    """youtube|netflix|prime video|twitch""" to "動画",
    """spotify|music|ミュージック""" to "音楽",
    """instagram|twitter|^x$|facebook|threads|tiktok""" to "SNS",
    """乗換|\bmaps\b|マップ|地図""" to "行き方の確認",
    """camera|カメラ|photos|フォト""" to "写真",
    """mercari|メルカリ|rakuten|楽天|amazon shopping|^amazon$|^shop$""" to "買い物",
    """bank|銀行|証券|paypay|wallet""" to "お金の管理",
    """terminal|ターミナル|powershell|\bcode\b|cursor|xcode|android studio|github""" to "プログラミング",
    """chrome|edge|safari|firefox|browser|ブラウザ|^google$""" to "調べもの",
).map { (pattern, doing) -> Regex(pattern, RegexOption.IGNORE_CASE) to doing }
