// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import org.json.JSONArray
import org.json.JSONObject

/**
 * The diary as it is kept in a Google Doc somebody else reads and comments
 * on, newest day first:
 *
 *     (anything)              never touched
 *     20261228                HEADING_3
 *     0700 起床                one paragraph per line
 *     【思ったこと・感じたこと】    HEADING_4, then a list
 *     【質問など】               HEADING_4, then paragraphs
 *     20261227 …
 */
class Doc(
    val title: String, val id: String, val revision: String, private val tabId: String?,
    val paragraphs: List<Paragraph>, val days: List<Span>, val threads: List<Thread>,
) {
    /** One date's paragraphs, from its heading up to the next. */
    data class Span(val date: LocalDate, val from: Int, val to: Int)

    data class Paragraph(val start: Int, val end: Int, val text: String, val part: Part, val heading: Boolean)

    /** What people wrote beside paragraph [at]. */
    data class Thread(val at: Int, val open: Boolean, val posts: List<Post>)

    data class Post(val by: String, val text: String)

    enum class Part(val title: String, val mark: Regex?) {
        DAY("", null),
        FEEL("【思ったこと・感じたこと】", Regex("^【思ったこと")),
        ASK("【質問など】", Regex("^【質問")),
    }

    /** One line of the app's day, as the document should have it. */
    data class Entry(val key: String, val part: Part, val text: String)

    /** One row of the page: what the document will read once [Plan.requests] are sent. */
    data class Row(
        val text: String, val part: Part, val state: State, val key: String? = null,
        /** What it replaces, for [State.CHANGED]. */
        val before: String = "", val threads: List<Thread> = emptyList(),
    )

    enum class State {
        /** In both. */
        SAME,
        ADDED, CHANGED, REMOVED,
        /** Only in the document. */
        THEIRS,
    }

    class Plan(
        val rows: List<Row>, val requests: List<JSONObject>,
        /** What the document then holds of the app's, by key. */
        val written: Map<String, String>,
        /** Lines somebody changed or took out in the document: theirs stands. */
        val kept: Set<String>,
    )

    fun dates(): List<LocalDate> = days.map { it.date }.distinct()

    /** Days with something said about them, newest first. */
    fun advisedDates(): List<LocalDate> =
        threads.mapNotNull { thread -> days.firstOrNull { thread.at in it.from until it.to }?.date }.distinct().sortedDescending()

    /**
     * What brings [date] up to date with [entries]. [before] is what this app
     * wrote last time. Only paragraphs that still read so are changed or taken
     * out; whatever people wrote or edited in the document stays theirs.
     */
    fun plan(date: LocalDate, entries: List<Entry>, before: Map<String, String>): Plan {
        val wanted = entries.map { it.copy(text = it.text.trim().replace(LINE_BREAKS, SOFT_BREAK)) }.filter { it.text.isNotEmpty() }
        val day = days.firstOrNull { it.date == date } ?: return newDay(date, wanted)
        val own = paragraphs.subList(day.from, day.to)
        val used = hashSetOf(0)
        fun claim(text: String, part: Part?): Int? = own.indices.firstOrNull {
            it !in used && !own[it].heading && own[it].text.trim() == text && (part == null || own[it].part == part)
        }?.also { used += it }

        val edits = ArrayList<Pair<Int, List<JSONObject>>>()
        val written = LinkedHashMap<String, String>()
        val kept = LinkedHashSet<String>()
        val place = HashMap<String, Int>()
        val states = HashMap<Int, Row>()
        val lowest = HashMap<Part, Int>()
        fun remove(at: Int) {
            // The document's very last line break cannot be deleted.
            if (day.from + at == paragraphs.lastIndex) return
            states[at] = Row(own[at].text, own[at].part, State.REMOVED)
            edits += own[at].start to listOf(delete(own[at].start, own[at].end))
        }
        for (entry in wanted) {
            val old = before[entry.key]
            val byOld = old?.let { claim(it, entry.part) }
            if (byOld != null && old != entry.text && byOld < (lowest[entry.part] ?: 0)) {
                remove(byOld) // It moved past another line, e.g. its time was put right.
                continue
            }
            val at = byOld ?: claim(entry.text, entry.part)
            if (at == null) {
                if (old != null) {
                    kept += entry.key
                    written[entry.key] = old
                }
                continue
            }
            val now = own[at].text
            if (byOld != null && old != entry.text) {
                val indent = now.length - now.trimStart().length
                edits += own[at].start to rewording(own[at].start + indent, old, entry.text)
                states[at] = Row(entry.text, entry.part, State.CHANGED, entry.key, old)
            } else {
                states[at] = Row(entry.text, entry.part, State.SAME, entry.key)
            }
            place[entry.key] = at
            lowest[entry.part] = maxOf(lowest[entry.part] ?: 0, at)
            written[entry.key] = entry.text
        }
        for ((key, text) in before) if (wanted.none { it.key == key }) claim(text, null)?.let(::remove)

        // New lines go below the line they follow in the app.
        val fresh = HashMap<Int, ArrayList<Entry>>()
        val titled = HashSet<Part>()
        for (part in Part.entries) {
            val mine = wanted.filter { it.part == part }
            val heading = if (part == Part.DAY) 0 else own.indexOfFirst { it.heading && it.part == part }
            val last = own.indices.lastOrNull { it == heading || own[it].part == part && !own[it].heading && it > 0 && own[it].text.isNotBlank() }
            var after: Int? = null
            for (entry in mine) {
                val there = place[entry.key]
                if (there != null) after = there
                if (there != null || entry.key in kept) continue
                val spot = when {
                    heading < 0 -> own.lastIndex
                    clock(entry.text) != null && part == Part.DAY -> maxOf(after ?: 0, timeSpot(own, entry))
                    // Sums of the day close it; an all-day event opens it.
                    part == Part.DAY && !entry.text.startsWith(ALL_DAY) -> last!!
                    else -> after ?: if (part == Part.DAY || mine.any { it.key in place }) heading else last!!
                }
                if (heading < 0) titled += part
                fresh.getOrPut(spot) { ArrayList() } += entry
                written[entry.key] = entry.text
            }
        }
        for ((at, block) in fresh) {
            val end = day.from + at == paragraphs.lastIndex
            edits += (if (end) own[at].end - 1 else own[at].end) to insertion(own[at].end, blocks(block, titled), end)
        }
        val rows = ArrayList<Row>()
        own.forEachIndexed { at, paragraph ->
            val said = threads.filter { it.at == day.from + at }
            val row = states[at] ?: Row(paragraph.text.trim(), paragraph.part, State.THEIRS)
            if (at > 0 && !paragraph.heading && paragraph.text.isNotBlank()) rows += row.copy(threads = said)
            else if (said.isNotEmpty()) rows += Row("", paragraph.part, State.SAME, threads = said)
            fresh[at]?.forEach { rows += Row(it.text, it.part, State.ADDED, it.key) }
        }
        // From the bottom up, so that no edit moves another's position. Where
        // a line starts, its own edits (listed first) precede an insertion.
        return Plan(rows.sortedBy { it.part }, edits.sortedByDescending { it.first }.flatMap { it.second }, written, kept)
    }

    private fun newDay(date: LocalDate, wanted: List<Entry>): Plan {
        // Above the first older day; the days need not be in perfect order.
        val next = days.firstOrNull { it.date < date }
        if (next == null || wanted.isEmpty()) return Plan(emptyList(), emptyList(), emptyMap(), emptySet())
        val block = listOf(Block(date.format(DateTimeFormatter.BASIC_ISO_DATE), "HEADING_3")) + Part.entries.flatMap { part ->
            blocks(wanted.filter { it.part == part }, emptySet()).let { if (part == Part.DAY) it else listOf(Block(part.title, "HEADING_4")) + it }
        }
        return Plan(
            wanted.sortedBy { it.part }.map { Row(it.text, it.part, State.ADDED, it.key) },
            insertion(paragraphs[next.from].start, block, false), wanted.associate { it.key to it.text }, emptySet())
    }

    /** Below the last line with an earlier time, whoever wrote it. */
    private fun timeSpot(own: List<Paragraph>, entry: Entry): Int {
        val time = clock(entry.text) ?: return 0
        return own.indices.lastOrNull { at -> own[at].part == Part.DAY && at > 0 && clock(own[at].text)?.let { it <= time } == true } ?: 0
    }

    private class Block(val text: String, val style: String? = null, val bullet: Boolean = false)

    private fun blocks(entries: List<Entry>, titled: Set<Part>): List<Block> = entries.groupBy { it.part }.toSortedMap().flatMap { (part, lines) ->
        (if (part in titled) listOf(Block(part.title, "HEADING_4")) else emptyList()) +
            lines.map { Block(it.text, bullet = part == Part.FEEL) }
    }

    /** Whole paragraphs, free of the style of what they are put next to. */
    private fun insertion(start: Int, block: List<Block>, atEnd: Boolean): List<JSONObject> {
        val text = block.joinToString("\n") { it.text }
        // The end of a document has no paragraph to go in front of.
        val requests = arrayListOf(insert(if (atEnd) start - 1 else start, if (atEnd) "\n$text" else "$text\n"))
        val all = range(start, start + text.length + 1)
        requests += JSONObject().put("deleteParagraphBullets", JSONObject().put("range", all))
        requests += paragraphStyle(all, "NORMAL_TEXT", "*")
        requests += JSONObject().put("updateTextStyle", JSONObject()
            .put("range", range(start, start + text.length)).put("fields", "*").put("textStyle", JSONObject()))
        val lists = ArrayList<IntRange>()
        var at = start
        for (one in block) {
            val end = at + one.text.length + 1
            if (one.style != null) requests += paragraphStyle(range(at, end), one.style, "namedStyleType")
            if (one.bullet) {
                if (lists.lastOrNull()?.last == at) lists[lists.lastIndex] = lists.last().first..end else lists += at..end
            }
            at = end
        }
        return requests + lists.map {
            JSONObject().put("createParagraphBullets", JSONObject()
                .put("range", range(it.first, it.last)).put("bulletPreset", "BULLET_DISC_CIRCLE_SQUARE"))
        }
    }

    /** Changes only the characters that differ, so that comments hanging on the rest of the line stay. */
    private fun rewording(start: Int, old: String, new: String): List<JSONObject> {
        var head = old.commonPrefixWith(new).length
        if (head > 0 && old[head - 1].isHighSurrogate()) head--
        var tail = old.drop(head).commonSuffixWith(new.drop(head)).length
        if (tail > 0 && old[old.length - tail].isLowSurrogate()) tail--
        val added = new.substring(head, new.length - tail)
        val gone = old.length - tail - head
        val from = start + head
        return listOfNotNull(
            if (added.isEmpty()) null else insert(from, added),
            if (gone == 0) null else delete(from + added.length, from + added.length + gone))
    }

    private fun insert(at: Int, text: String) = JSONObject().put("insertText", JSONObject()
        .put("text", text).put("location", JSONObject().put("index", at).putOpt("tabId", tabId)))

    private fun delete(from: Int, to: Int) = JSONObject().put("deleteContentRange", JSONObject().put("range", range(from, to)))

    private fun range(from: Int, to: Int) = JSONObject().put("startIndex", from).put("endIndex", to).putOpt("tabId", tabId)

    private fun paragraphStyle(range: JSONObject, style: String, fields: String) = JSONObject().put("updateParagraphStyle", JSONObject()
        .put("range", range).put("fields", fields).put("paragraphStyle", JSONObject().put("namedStyleType", style)))

    companion object {
        /** The parts of a document [of] reads. */
        const val FIELDS = "documentId,title,revisionId,comments(anchorId,status,plainTextQuote,headPost(author(displayName),content,deleted)," +
            "replies(author(displayName),content,deleted)),tabs(tabProperties(tabId),childTabs,documentTab(commentAnchors," +
            "body(content(startIndex,endIndex,paragraph(paragraphStyle(namedStyleType),elements(startIndex,textRun(content)))))))"

        private val LINE_BREAKS = Regex("""\s*\n\s*""")
        /** A line break inside one paragraph. */
        private const val SOFT_BREAK = "\u000b"
        private val DATE = Regex("""^\s*(20\d{2})(\d{2})(\d{2})(?!\d)""")

        fun of(json: JSONObject): Doc {
            val tabs = flat(json.optJSONArray("tabs")).map { tab -> tab to read(tab) }
            // The tab with the most days is the diary; others are templates.
            val (tab, read) = tabs.maxByOrNull { it.second.second.size } ?: (JSONObject() to (emptyList<Paragraph>() to emptyList()))
            val (paragraphs, days) = read
            val anchors = tab.optJSONObject("documentTab")?.optJSONObject("commentAnchors")
            return Doc(
                json.optString("title"), json.optString("documentId"), json.optString("revisionId"),
                tab.optJSONObject("tabProperties")?.optString("tabId")?.ifEmpty { null }, paragraphs, days,
                json.optJSONArray("comments").objects().mapNotNull { thread(it, anchors, paragraphs) })
        }

        private fun flat(tabs: JSONArray?): List<JSONObject> = tabs.objects().flatMap { listOf(it) + flat(it.optJSONArray("childTabs")) }

        private fun read(tab: JSONObject): Pair<List<Paragraph>, List<Span>> {
            val content = tab.optJSONObject("documentTab")?.optJSONObject("body")?.optJSONArray("content").objects()
            val days = ArrayList<Span>()
            var part = Part.DAY
            val paragraphs = content.mapIndexed { at, element ->
                val paragraph = element.optJSONObject("paragraph")
                // Anything but text (an image, a chip) makes a paragraph not ours.
                val text = paragraph?.optJSONArray("elements").objects()
                    .joinToString("") { it.optJSONObject("textRun")?.optString("content") ?: "\ufffc" }.removeSuffix("\n")
                val styled = paragraph?.optJSONObject("paragraphStyle")?.optString("namedStyleType").orEmpty().startsWith("HEADING")
                val date = if (styled) DATE.find(text)?.let(::dateOf) else null
                val opened = if (days.isEmpty()) null else Part.entries.firstOrNull { it.mark?.containsMatchIn(text) == true }
                if (date != null) {
                    days.lastOrNull()?.let { days[days.lastIndex] = it.copy(to = at) }
                    days += Span(date, at, content.size)
                    part = Part.DAY
                } else if (opened != null) {
                    part = opened
                }
                Paragraph(element.optInt("startIndex"), element.optInt("endIndex"), text, part, opened != null && date == null)
            }
            return paragraphs to days
        }

        /** Null for a slip such as 20261301. */
        private fun dateOf(match: MatchResult): LocalDate? = try {
            val (year, month, day) = match.destructured
            LocalDate.of(year.toInt(), month.toInt(), day.toInt())
        } catch (_: java.time.DateTimeException) {
            null
        }

        private fun thread(json: JSONObject, anchors: JSONObject?, paragraphs: List<Paragraph>): Thread? {
            val start = anchors?.optJSONObject(json.optString("anchorId"))?.optJSONArray("ranges")?.optJSONObject(0)?.optInt("startIndex")
            val quote = json.optString("plainTextQuote").lineSequence().first().trim()
            val at = when {
                start != null -> paragraphs.indexOfFirst { start >= it.start && start < it.end }
                quote.isNotEmpty() -> paragraphs.indexOfFirst { quote in it.text }
                else -> -1
            }
            val posts = (listOf(json.optJSONObject("headPost")) + json.optJSONArray("replies").objects())
                .filter { it != null && !it.optBoolean("deleted") && it.optString("content").isNotBlank() }
                .map { Post(it!!.optJSONObject("author")?.optString("displayName").orEmpty(), it.optString("content").trim()) }
            return if (at < 0 || posts.isEmpty()) null else Thread(at, json.optString("status") != "RESOLVED", posts)
        }

        private fun JSONArray?.objects(): List<JSONObject> = if (this == null) emptyList() else List(length()) { getJSONObject(it) }
    }
}

/** "1846" of "1846ごろ 散歩". */
private fun clock(text: String): String? = CLOCK.find(text)?.value?.trim()
private val CLOCK = Regex("""^\s*([01]\d|2[0-3])[0-5]\d(?!\d)""")

private const val ALL_DAY = "（終日）"

/** The day as lines for the document. */
fun Diary.entries(zone: ZoneId = ZoneId.systemDefault()): List<Doc.Entry> = buildList {
    allDay.forEach { add(Doc.Entry("allday:$it", Doc.Part.DAY, "$ALL_DAY$it")) }
    lines.forEach { line ->
        // "–1520 会議" at 1440 is written as people do: 1440–1520 会議.
        val gap = if (line.text.firstOrNull() in SPANS) "" else " "
        add(Doc.Entry(line.key, Doc.Part.DAY, if (line.timed) hhmm(line.atMs, zone) + gap + line.text else line.text))
    }
    facts.forEach { add(Doc.Entry("fact:${it.name}", Doc.Part.DAY, it.sentence)) }
    for ((part, notes) in listOf(Doc.Part.FEEL to feelings, Doc.Part.ASK to questions)) {
        notes.flatMap { note -> note.text.lines().filter { it.isNotBlank() }.mapIndexed { i, text -> "${note.key}:$i" to text } }
            .forEach { (key, text) -> add(Doc.Entry(key, part, text.trim())) }
    }
}

private val SPANS = setOf('–', '-', '〜', '~', '、')

/** Kept back until the owner says otherwise: other people's names, and what was watched. */
fun Doc.Entry.isPrivate() = key.startsWith("call:") || key == "fact:観た・聴いた"

/** A paragraph of the document as a line of the app: when, or null without a time, and the words. */
fun lineOf(text: String, dayStartMs: Long): Pair<Long?, String> {
    val time = clock(text) ?: return null to text.trim()
    val rest = text.trim().drop(4).trim()
    if (rest.isEmpty()) return null to text.trim()
    return dayStartMs + (time.take(2).toLong() * 60 + time.drop(2).toLong()) * 60_000 to rest.replace("\u000b", "\n")
}

/** Which of the app's lines was edited into [text] in the document. */
fun editedInto(text: String, candidates: Map<String, String>): String? =
    candidates.entries.firstOrNull { clock(it.value) != null && clock(it.value) == clock(text) }?.key
        ?: candidates.entries.map { it.key to it.value.commonPrefixWith(text).length + it.value.commonSuffixWith(text).length }
            .filter { (key, same) -> same * 2 >= candidates.getValue(key).length }.maxByOrNull { it.second }?.first
