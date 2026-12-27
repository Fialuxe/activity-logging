// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.net.Uri
import io.github.fialuxe.activitylog.ui.duration
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter

data class CalendarEntry(
    val title: String, val startMs: Long, val endMs: Long,
    val allDay: Boolean = false, val description: String = "",
)

data class Photo(val atMs: Long, val uri: Uri)

data class Call(val atMs: Long, val name: String, val durationMs: Long)

/** Everything one day left behind, before it is put into words. */
data class Traces(
    val calendar: List<CalendarEntry> = emptyList(),
    val moves: List<Move> = emptyList(),
    val modes: List<ModeChange> = emptyList(),
    val notes: List<Note> = emptyList(),
    val photos: List<Photo> = emptyList(),
    val calls: List<Call> = emptyList(),
    val plays: List<Play> = emptyList(),
    val steps: Int? = null,
    val phone: Day? = null,
    /** Phone use from the evening before, to tell when the night ended. */
    val night: List<Session> = emptyList(),
)

enum class Where { UNKNOWN, HOME, OUT, MOVING }

/** One line of the day. [where] is where the owner was from here on. */
data class Line(
    val atMs: Long,
    val text: String,
    val where: Where = Where.UNKNOWN,
    val note: Note? = null,
    val place: Place? = null,
    val photos: List<Photo> = emptyList(),
    /** False for a note added to a past day without saying when. */
    val timed: Boolean = true,
)

data class Diary(
    val date: LocalDate,
    val allDay: List<String>,
    val lines: List<Line>,
    val facts: List<Pair<String, String>>,
    val feelings: List<Note>,
    val questions: List<Note>,
    /** Where the owner was when the day began. */
    val opening: Where = Where.UNKNOWN,
) {
    /** The owner's own report format, ready to paste. */
    fun text(zone: ZoneId = ZoneId.systemDefault()): String = buildList {
        add("### ${date.format(DateTimeFormatter.BASIC_ISO_DATE)}")
        allDay.forEach { add("（終日）$it") }
        lines.forEach { add(if (it.timed) "${hhmm(it.atMs, zone)} ${it.text}" else it.text) }
        facts.forEach { (name, value) -> add("（$name）$value") }
        add("#### 【思ったこと・感じたこと】")
        feelings.forEach { add(it.text) }
        add("#### 【質問など】")
        questions.forEach { add(it.text) }
    }.joinToString("\n\n")
}

private val HHMM = DateTimeFormatter.ofPattern("HHmm")

fun hhmm(ms: Long, zone: ZoneId = ZoneId.systemDefault()): String = HHMM.format(Instant.ofEpochMilli(ms).atZone(zone))

fun diaryOf(date: LocalDate, startMs: Long, endMs: Long, traces: Traces): Diary {
    val lines = ArrayList<Line>()
    fun inDay(ms: Long) = ms in startMs until endMs

    val (sleeps, entries) = traces.calendar.partition { it.isSleep }
    for (sleep in sleeps) {
        val nap = sleep.title.equals("Nap", ignoreCase = true) || sleep.title.contains("昼寝")
        if (inDay(sleep.startMs)) lines += Line(sleep.startMs, if (nap) "仮眠" else "睡眠")
        if (inDay(sleep.endMs)) {
            lines += Line(sleep.endMs, "起床（${if (nap) "仮眠" else "睡眠"} ${duration(sleep.asleepMs)}）")
        }
    }
    if (sleeps.none { inDay(it.endMs) }) {
        wakingUp(traces.night, startMs)?.let { lines += Line(it, "起床（推定）") }
    }

    val written = HashSet<String>()
    for (entry in entries) {
        val marker = MARKER.find(entry.description)
        when {
            // The Worker's own notes on this phone would only repeat the day.
            marker != null && "android" in marker.groupValues[1] -> Unit
            marker != null -> if (inDay(entry.startMs) && entry.endMs - entry.startMs >= LONG_PC_MS) {
                lines += Line(
                    entry.startMs, "PC：${entry.title.replace(TIME_PREFIX, "")}（${duration(entry.endMs - entry.startMs)}）")
            }
            // The same event often sits in several shared calendars.
            entry.allDay || !inDay(entry.startMs) || !written.add("${entry.startMs}${entry.title}") -> Unit
            else -> lines += Line(entry.startMs, entry.title)
        }
    }

    val opening = traces.moves.firstOrNull { it.atMs < startMs }
    var previous = opening
    for (move in traces.moves.filter { inDay(it.atMs) }) {
        lines += Line(move.atMs, move.sentence(previous, traces.modes), move.where, place = move.place)
        previous = move
    }

    for (group in traces.photos.sortedBy { it.atMs }.inBursts()) {
        lines += Line(group.first().atMs, "写真 ${group.size}枚", photos = group)
    }
    for (call in traces.calls) lines += Line(call.atMs, "通話 ${call.name}（${duration(call.durationMs)}）")
    for (note in traces.notes) {
        if (note.kind == NoteKind.FEEL || note.kind == NoteKind.ASK) continue
        lines += Line(note.atMs, note.kind.prefix + note.text, note = note, timed = note.atMs < endMs - UNTIMED_MS)
    }

    // Every line learns where the owner was from the last move before it.
    var where = opening?.where ?: Where.UNKNOWN
    val placed = lines.sortedBy { it.atMs }.map { line ->
        if (line.where != Where.UNKNOWN) where = line.where
        line.copy(where = where)
    }
    return Diary(
        date, entries.filter { it.allDay }.map { it.title }.distinct(), placed, facts(traces),
        traces.notes.filter { it.kind == NoteKind.FEEL }, traces.notes.filter { it.kind == NoteKind.ASK },
        opening?.where ?: Where.UNKNOWN)
}

private val Move.where get() = when {
    !arrived -> Where.MOVING
    place.home -> Where.HOME
    else -> Where.OUT
}

val Place.label get() = name.ifEmpty { "名前のない場所" }

private fun Move.sentence(before: Move?, modes: List<ModeChange>): String {
    val spent = before?.takeIf { it.arrived != arrived }?.let { atMs - it.atMs }?.takeIf { it >= 60_000 }
    if (!arrived) {
        if (place.home) return "外出"
        return "${place.label} 発" + if (spent != null) "（滞在 ${duration(spent)}）" else ""
    }
    val round = before?.place?.id == place.id
    val how = if (spent == null) "" else transport(modes, before.atMs, atMs)
    return (if (place.home) "帰宅" else "${place.label} 着") +
        if (spent == null) "" else
            "（${if (round) "外出" else "移動"} ${duration(spent)}${if (how.isEmpty()) "" else "：$how"}）"
}

private fun facts(traces: Traces) = buildList {
    traces.phone?.takeIf { it.totalMs >= 60_000 }?.let { day ->
        val apps = day.apps.take(4).filter { it.durationMs >= 60_000 }.joinToString("、") { "${it.app} ${duration(it.durationMs)}" }
        add("スマホ" to duration(day.totalMs) + if (apps.isEmpty()) "" else "：$apps")
    }
    traces.steps?.takeIf { it > 0 }?.let { add("歩数" to "%,d歩".format(it)) }
    val heard = traces.plays.groupBy { it.title }.mapValues { (_, plays) -> plays.sumOf { it.endMs - it.startMs } }
        .filter { it.value >= LONG_PLAY_MS }.entries.sortedByDescending { it.value }.take(5)
    if (heard.isNotEmpty()) add("観た・聴いた" to heard.joinToString("") { "「${it.key}」" })
}

private val CalendarEntry.isSleep get() =
    !allDay && title.lowercase() in SLEEP_TITLES && ("Asleep" in description || "Sleep session" in description)

/** The tracker's own count leaves out lying awake. */
private val CalendarEntry.asleepMs: Long get() {
    val found = ASLEEP.find(description) ?: return endMs - startMs
    val (hours, minutes) = found.destructured
    return ((hours.toLongOrNull() ?: 0) * 60 + (minutes.toLongOrNull() ?: 0)) * 60_000
}

/** Without a sleep tracker: the first use after the night's longest silence. */
private fun wakingUp(night: List<Session>, startMs: Long): Long? = night.zipWithNext()
    .filter { (before, after) ->
        after.startMs - before.endMs >= NIGHT_MS && after.startMs - startMs in 3 * HOUR_MS..15 * HOUR_MS
    }
    .maxByOrNull { (before, after) -> after.startMs - before.endMs }?.second?.startMs

private fun List<Photo>.inBursts(): List<List<Photo>> = fold(ArrayList<ArrayList<Photo>>()) { groups, photo ->
    val last = groups.lastOrNull()
    if (last != null && photo.atMs - last.last().atMs <= BURST_MS) last += photo else groups += arrayListOf(photo)
    groups
}

/** "1530 休憩" means 15:30 of that day; without a time it is now. */
fun noteTime(input: String, startMs: Long, endMs: Long, nowMs: Long): Pair<Long, String> {
    val match = WRITTEN_TIME.find(input.trim())
    if (match != null) {
        val (hour, minute, text) = match.destructured
        return startMs + (hour.toLong() * 60 + minute.toLong()) * 60_000 to text.trim()
    }
    return (if (nowMs in startMs until endMs) minOf(nowMs, endMs - UNTIMED_MS - 1) else endMs - 1) to input.trim()
}

private const val HOUR_MS = 3_600_000L
private const val NIGHT_MS = 3 * HOUR_MS
private const val LONG_PC_MS = 15 * 60_000L
private const val LONG_PLAY_MS = 3 * 60_000L
private const val BURST_MS = 20 * 60_000L

/** A note at the very end of a day is one whose time was never given. */
private const val UNTIMED_MS = 1_000L
private val SLEEP_TITLES = setOf("sleep", "nap", "睡眠", "昼寝")
private val ASLEEP = Regex("""Asleep: (?:(\d+)h)? ?(?:(\d+)m)?""")
private val MARKER = Regex("""activity-log:([^:\s]+):\d{4}-""")
private val TIME_PREFIX = Regex("""^\d{1,2}:\d{2}(–\d{1,2}:\d{2})?（[^）]*）""")
private val WRITTEN_TIME = Regex("""^([01]\d|2[0-3]):?([0-5]\d)[ 　]+(\S.*)$""", RegexOption.DOT_MATCHES_ALL)
