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
    val edits: Map<String, Edit> = emptyMap(),
    /** What the owner calls each project, by [Line.project]. */
    val projects: Map<String, String> = emptyMap(),
    /** Apps to call by name; of the others, only what is done in them. */
    val namedApps: Set<String> = emptySet(),
)

enum class Where { UNKNOWN, HOME, OUT, MOVING }

/** One line of the day. [where] is where the owner was from here on. */
data class Line(
    val atMs: Long,
    val text: String,
    /** Stays the same while the wording changes. */
    val key: String,
    val where: Where = Where.UNKNOWN,
    val note: Note? = null,
    val place: Place? = null,
    /** The folder worked in, when the line is about one. */
    val project: String? = null,
    /** The part of [text] that names the place or project. */
    val name: String = "",
    val photos: List<Photo> = emptyList(),
    /** False for a note added to a past day without saying when. */
    val timed: Boolean = true,
    /** Noticed by the phone, then put right by the owner. */
    val edited: Boolean = false,
)

/** Something about the whole day; [sentence] is how the report puts it. */
data class Fact(val name: String, val value: String, val sentence: String)

data class Diary(
    val date: LocalDate,
    val allDay: List<String>,
    val lines: List<Line>,
    val facts: List<Fact>,
    val feelings: List<Note>,
    val questions: List<Note>,
    /** Where the owner was when the day began. */
    val opening: Where = Where.UNKNOWN,
    val startMs: Long = 0,
    val endMs: Long = 0,
) {
    fun timeOfNew(nowMs: Long) = timeOfNew(startMs, endMs, nowMs)
    fun isUntimed(atMs: Long) = atMs >= endMs - UNTIMED_MS

    /** The owner's own report format, ready to paste. */
    fun text(zone: ZoneId = ZoneId.systemDefault()): String = buildList {
        add("### ${date.format(DateTimeFormatter.BASIC_ISO_DATE)}")
        allDay.forEach { add("（終日）$it") }
        lines.forEach { add(if (it.timed) "${hhmm(it.atMs, zone)} ${it.text}" else it.text) }
        facts.forEach { add(it.sentence) }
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
        if (inDay(sleep.startMs)) lines += Line(sleep.startMs, if (nap) "仮眠" else "睡眠", "sleep:${sleep.startMs}")
        if (inDay(sleep.endMs)) {
            lines += Line(sleep.endMs, "起床（${if (nap) "仮眠" else "睡眠"} ${duration(sleep.asleepMs)}）", "wake:${sleep.endMs}")
        }
    }
    if (sleeps.none { inDay(it.endMs) }) {
        wakingUp(traces.night, startMs)?.let { lines += Line(it, "起床（推定）", "wake:$it") }
    }

    val written = HashSet<String>()
    val claude = ArrayList<Work>()
    for (entry in entries) {
        val marker = MARKER.find(entry.description)
        when {
            // The Worker's own notes on this phone would only repeat the day.
            marker != null && "android" in marker.groupValues[1] -> Unit
            // Its titles are prompts: what was worked on says more.
            marker != null && CLAUDE_CODE.matches(entry.title) -> if (inDay(entry.startMs)) {
                val project = CLAUDE_CODE.find(entry.title)!!.groupValues[1].trim()
                val result = RESULT.find(entry.description)?.groupValues?.get(1).orEmpty()
                claude += Work(project, entry.startMs, entry.endMs, entry.endMs - entry.startMs, result)
            }
            marker != null -> if (inDay(entry.startMs) && entry.endMs - entry.startMs >= LONG_PC_MS) {
                lines += Line(
                    entry.startMs, atComputer(entry.title.replace(TIME_PREFIX, ""), duration(entry.endMs - entry.startMs), traces.namedApps),
                    "pc:${entry.startMs}")
            }
            // The same event often sits in several shared calendars.
            entry.allDay || !inDay(entry.startMs) || !written.add("${entry.startMs}${entry.title}") -> Unit
            else -> lines += Line(entry.startMs, entry.title, "event:${entry.startMs}:${entry.title}")
        }
    }

    for (work in claude.sortedBy { it.startMs }.inStretches().filter { it.workedMs >= LONG_PC_MS }) {
        val project = work.project.lowercase()
        // A folder's name says little to others; the owner can give it a better one.
        val name = traces.projects[project] ?: if (project.isEmpty()) "開発" else "開発（${work.project}）"
        // What came of it helps only in the reader's language.
        val result = work.result.takeIf { JAPANESE.containsMatchIn(it) }?.let { "。$it" }.orEmpty()
        lines += Line(
            work.startMs, "$WITH_AI${name}に${duration(work.workedMs)}取り組んだ$result", "pc:${work.startMs}",
            project = project.ifEmpty { null }, name = name)
    }

    val opening = traces.moves.firstOrNull { it.atMs < startMs }
    var previous = opening
    for (move in traces.moves.filter { inDay(it.atMs) }) {
        // The very first place is where the phone began to watch, not an arrival.
        val words = if (previous == null && move.arrived) "" else move.sentence(previous, traces.modes)
        lines += Line(move.atMs, words, "move:${move.atMs}", move.where, place = move.place, name = move.place.label)
        previous = move
    }

    for (group in traces.photos.sortedBy { it.atMs }.inBursts()) {
        lines += Line(group.first().atMs, "写真を${group.size}枚撮った", "photo:${group.first().atMs}", photos = group)
    }
    for (call in traces.calls) lines += Line(call.atMs, "${call.name}と${duration(call.durationMs)}電話した", "call:${call.atMs}")
    for (note in traces.notes) {
        if (note.kind == NoteKind.FEEL || note.kind == NoteKind.ASK) continue
        lines += Line(note.atMs, note.kind.prefix + note.text, note.key, note = note, timed = note.atMs < endMs - UNTIMED_MS)
    }

    // Every line learns where the owner was from the last move before it.
    var where = opening?.where ?: Where.UNKNOWN
    val placed = lines.sortedBy { it.atMs }.map { line ->
        if (line.where != Where.UNKNOWN) where = line.where
        line.copy(where = where)
    }.filter { it.text.isNotEmpty() }.mapNotNull { line ->
        val edit = traces.edits[line.key] ?: return@mapNotNull line
        if (edit.text.isEmpty()) null else line.copy(atMs = edit.atMs, text = edit.text, edited = true)
    }.sortedBy { it.atMs }
    return Diary(
        date, entries.filter { it.allDay }.map { it.title }.distinct(), placed, facts(traces),
        traces.notes.filter { it.kind == NoteKind.FEEL }, traces.notes.filter { it.kind == NoteKind.ASK },
        opening?.where ?: Where.UNKNOWN, startMs, endMs)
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
        return "${place.label}を出た" + if (spent != null) "（滞在 ${duration(spent)}）" else ""
    }
    val round = before?.place?.id == place.id
    val how = if (spent == null) "" else transport(modes, before.atMs, atMs)
    return (if (place.home) "帰宅" else "${place.label}に着いた") +
        if (spent == null) "" else
            "（${if (round) "外出" else "移動"} ${duration(spent)}${if (how.isEmpty()) "" else "：$how"}）"
}

/** [title] as worker/calendar.js writes it: "App ⇄ App / what — why". */
private fun atComputer(title: String, time: String, named: Set<String>): String {
    val apps = title.substringBefore(" / ").substringBefore(" — ").split(" ⇄ ", ", ")
    val what = title.substringAfter(" / ", "").substringBefore(" — ").trim()
    val doings = apps.mapNotNull { if (it in named) it else doingIn(it) }.distinct()
    return "PCで" + (if (doings.all { it in named }) "${doings.ifEmpty { apps }.joinToString("と")}を${time}使った" else "${doings.joinToString("と")}を${time}した") +
        if (what.isEmpty()) "" else "（$what）"
}

private data class Work(val project: String, val startMs: Long, val endMs: Long, val workedMs: Long, val result: String)

/** The same project goes on until another begins or a long break. */
private fun List<Work>.inStretches(): List<Work> = fold(ArrayList()) { stretches, work ->
    val last = stretches.lastOrNull()
    if (last != null && last.project == work.project && work.startMs - last.endMs < BREAK_MS) {
        stretches[stretches.lastIndex] = last.copy(
            endMs = work.endMs, workedMs = last.workedMs + work.workedMs, result = work.result.ifEmpty { last.result })
    } else {
        stretches += work
    }
    stretches
}

private fun facts(traces: Traces) = buildList {
    traces.phone?.takeIf { it.totalMs >= 60_000 }?.let { day ->
        val (named, others) = day.apps.partition { it.app in traces.namedApps }
        val doings = (named.filter { it.durationMs >= 60_000 }.map { it.app to it.durationMs } +
            others.groupBy { doingIn(it.app) }.mapNotNull { (doing, apps) -> doing?.to(apps.sumOf { it.durationMs }) }
                .filter { it.second >= NOTABLE_MS }.sortedByDescending { it.second }.take(4)).sortedByDescending { it.second }
        val inside = if (doings.isEmpty()) "" else
            doings.joinToString("、", "（", if (day.totalMs - doings.sumOf { it.second } >= NOTABLE_MS) "など）" else "）") {
                "${it.first} ${duration(it.second)}"
            }
        val total = duration(day.totalMs)
        add(Fact("スマホ", total + inside, "スマホを${total}使った$inside"))
    }
    traces.steps?.takeIf { it > 0 }?.let { add(Fact("歩数", "%,d歩".format(it), "%,d歩歩いた".format(it))) }
    val heard = traces.plays.groupBy { it.title }.mapValues { (_, plays) -> plays.sumOf { it.endMs - it.startMs } }
        .filter { it.value >= LONG_PLAY_MS }.entries.sortedByDescending { it.value }.take(5)
    if (heard.isNotEmpty()) {
        val titles = heard.joinToString("") { "「${it.key}」" }
        add(Fact("観た・聴いた", titles, "${titles}を観た・聴いた"))
    }
}

private val CalendarEntry.isSleep get() =
    !allDay && title.lowercase() in SLEEP_TITLES && ("Asleep" in description || "Sleep session" in description)

/** Sleep, or work on a computer: what the diary is made of. */
val CalendarEntry.isRecord get() = isSleep || MARKER.find(description)?.let { "android" !in it.groupValues[1] } ?: false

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

val Note.key get() = "note:$id"

/** "1530 休憩" means 15:30 of that day. Null when no time is written. */
fun writtenTime(input: String, startMs: Long): Pair<Long, String>? =
    WRITTEN_TIME.find(input.trim())?.destructured?.let { (hour, minute, text) ->
        startMs + (hour.toLong() * 60 + minute.toLong()) * 60_000 to text.trim()
    }

/** When something added now belongs: a past day gets it last, without a time. */
fun timeOfNew(startMs: Long, endMs: Long, nowMs: Long): Long =
    if (nowMs in startMs until endMs) minOf(nowMs, endMs - UNTIMED_MS - 1) else endMs - 1

/** The new name, when only the place's or project's name in [line] was changed. */
fun renamed(line: Line, text: String): String? {
    val before = if (line.project != null) WITH_AI else ""
    if (line.edited || line.name.isEmpty() || !line.text.startsWith(before + line.name)) return null
    val rest = line.text.removePrefix(before + line.name)
    if (rest.isEmpty() || !text.startsWith(before) || !text.endsWith(rest)) return null
    return text.drop(before.length).removeSuffix(rest).trim().takeIf { it.isNotEmpty() && it != line.name }
}

private const val HOUR_MS = 3_600_000L
private const val NIGHT_MS = 3 * HOUR_MS
private const val LONG_PC_MS = 15 * 60_000L
private const val BREAK_MS = 60 * 60_000L
private const val LONG_PLAY_MS = 3 * 60_000L
private const val NOTABLE_MS = 5 * 60_000L
private const val BURST_MS = 20 * 60_000L

/** A note at the very end of a day is one whose time was never given. */
private const val UNTIMED_MS = 1_000L
private const val WITH_AI = "AIと"
private val JAPANESE = Regex("""[\p{IsHiragana}\p{IsKatakana}\p{IsHan}]""")
private val SLEEP_TITLES = setOf("sleep", "nap", "睡眠", "昼寝")
private val ASLEEP = Regex("""Asleep: (?:(\d+)h)? ?(?:(\d+)m)?""")
private val MARKER = Regex("""activity-log:([^:\s]+):\d{4}-""")
/** "14:34–15:31（57分）Claude Code / project — prompt" */
private val CLAUDE_CODE = Regex("""^(?:\d{1,2}:\d{2}(?:–\d{1,2}:\d{2})?（[^）]*）)?Claude Code(?: / (.*?))?(?: — .*)?$""", RegexOption.DOT_MATCHES_ALL)
/** What came of it, as worker/calendar.js writes it. */
private val RESULT = Regex("""(?m)^\d{1,2}:\d{2} 結果：(.+)$""")
private val TIME_PREFIX = Regex("""^\d{1,2}:\d{2}(–\d{1,2}:\d{2})?（[^）]*）""")
private val WRITTEN_TIME = Regex("""^([01]\d|2[0-3]):?([0-5]\d)[ 　]+(\S.*)$""", RegexOption.DOT_MATCHES_ALL)
