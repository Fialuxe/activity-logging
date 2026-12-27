// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

/** Colour groups, the same ones the calendar uses (worker/blocks.js CLUSTERS). */
enum class Cluster(val label: String) {
    BROWSING("調べもの"),
    WORK("連絡・仕事"),
    MUSE("Muse"),
    PERSONAL("個人"),
    ECONOMY("買い物・お金"),
    OTHER("その他");

    companion object {
        // First match wins, so the order is part of the rule.
        private val RULES = listOf(
            MUSE to """\bmuse\b""",
            ECONOMY to "mercari|amazon|paypay|bank|money|rakuten|shopping|wallet|finance|証券|銀行|メルカリ",
            PERSONAL to """\bline\b|bumble|messenger|instagram|whatsapp|telegram|勉強より|game|ゲーム|""" +
                "spotify|youtube|netflix|twitch",
            WORK to "slack|gmail|docs|drive|calendar|discord|teams|zoom|claude|notion|outlook|mail|カレンダー",
            BROWSING to "edge|chrome|google|firefox|browser|search|safari",
        ).map { (cluster, pattern) -> cluster to Regex(pattern, RegexOption.IGNORE_CASE) }

        fun of(label: String): Cluster =
            RULES.firstOrNull { (_, pattern) -> pattern.containsMatchIn(label) }?.first ?: OTHER
    }
}

data class Session(val app: String, val startMs: Long, val endMs: Long) {
    val cluster get() = Cluster.of(app)
    val durationMs get() = endMs - startMs
}

data class AppTotal(val app: String, val durationMs: Long) {
    val cluster get() = Cluster.of(app)
}

data class Day(val startMs: Long, val endMs: Long, val sessions: List<Session>, val unlocks: Int) {
    val totalMs = sessions.sumOf { it.durationMs }
    val apps = sessions.groupBy { it.app }
        .map { (app, list) -> AppTotal(app, list.sumOf { it.durationMs }) }
        .sortedByDescending { it.durationMs }
    val clusters = sessions.groupBy { it.cluster }
        .mapValues { (_, list) -> list.sumOf { it.durationMs } }
}

/**
 * Turns events into the day shown on screen. The calendar is computed by
 * the Worker from the same events; this follows its foreground rule only,
 * so the app has something to show before the first sync.
 *
 * [events] should start some hours before [startMs]: the app open at
 * midnight was opened before it. [labelOf] returns null for launchers and
 * system surfaces, which cover an app without ending its use.
 */
fun dayOf(
    events: List<PhoneEvent>,
    startMs: Long,
    endMs: Long,
    nowMs: Long,
    labelOf: (String) -> String?,
): Day {
    val sessions = ArrayList<Session>()
    // Opened and not yet paused, oldest first. The last one is in front.
    val open = ArrayList<String>()
    var frontSinceMs = 0L
    var lastEventMs = startMs
    var unlocks = 0

    fun closeFront(atMs: Long) {
        val label = open.lastOrNull()?.let(labelOf) ?: return
        val from = maxOf(frontSinceMs, startMs)
        val to = minOf(atMs, endMs, nowMs)
        if (to <= from) return
        val last = sessions.lastOrNull()
        if (last != null && last.app == label && from - last.endMs < JOIN_MS) {
            sessions[sessions.lastIndex] = last.copy(endMs = to)
        } else {
            sessions += Session(label, from, to)
        }
    }
    for (event in events) {
        val at = event.atMs
        when (event.type) {
            EventType.RESUMED -> {
                val name = event.packageName
                if (name != null && name != open.lastOrNull() && labelOf(name) != null) {
                    closeFront(at)
                    open.remove(name)
                    open += name
                    frontSinceMs = at
                }
            }
            EventType.PAUSED -> if (event.packageName == open.lastOrNull()) {
                closeFront(at)
                open.removeLastOrNull()
                frontSinceMs = at
            } else {
                open.remove(event.packageName)
            }
            EventType.SCREEN_OFF, EventType.LOCKED, EventType.SHUTDOWN -> {
                closeFront(at)
                open.clear()
            }
            // Power was cut: use ended at the last sign of life.
            EventType.STARTUP -> {
                closeFront(lastEventMs)
                open.clear()
            }
            EventType.UNLOCKED -> if (at in startMs until endMs) unlocks++
            else -> Unit
        }
        lastEventMs = at
    }
    closeFront(minOf(endMs, nowMs))
    return Day(startMs, endMs, sessions, unlocks)
}

/** Screens of one app hand over with a short gap; it is still one use. */
private const val JOIN_MS = 5_000L
