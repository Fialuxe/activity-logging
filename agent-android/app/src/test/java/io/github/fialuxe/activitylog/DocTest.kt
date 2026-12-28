// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import io.github.fialuxe.activitylog.Doc.Entry
import io.github.fialuxe.activitylog.Doc.Part.ASK
import io.github.fialuxe.activitylog.Doc.Part.DAY
import io.github.fialuxe.activitylog.Doc.Part.FEEL
import io.github.fialuxe.activitylog.Doc.State
import java.time.LocalDate
import java.time.ZoneId
import kotlin.random.Random
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

/** A document that applies requests the way Google's does. */
class FakeDoc(vararg lines: String) {
    data class Line(val text: String, val style: String = "NORMAL_TEXT", val bullet: Boolean = false)

    val lines = lines.mapTo(ArrayList()) {
        when {
            it.startsWith("### ") -> Line(it.drop(4), "HEADING_3")
            it.startsWith("#### ") -> Line(it.drop(5), "HEADING_4")
            it.startsWith("・") -> Line(it.drop(1), bullet = true)
            else -> Line(it)
        }
    }
    var comments = JSONArray()
    var anchors = JSONObject()

    fun json(): JSONObject {
        var at = 1
        val content = JSONArray().put(JSONObject().put("endIndex", 1))
        for (line in lines) {
            val end = at + line.text.length + 1
            content.put(JSONObject().put("startIndex", at).put("endIndex", end).put("paragraph", JSONObject()
                .put("paragraphStyle", JSONObject().put("namedStyleType", line.style))
                .put("elements", JSONArray().put(JSONObject().put("textRun", JSONObject().put("content", line.text + "\n"))))))
            at = end
        }
        val tab = JSONObject().put("tabProperties", JSONObject().put("tabId", "t.0"))
            .put("documentTab", JSONObject().put("commentAnchors", anchors).put("body", JSONObject().put("content", content)))
        return JSONObject().put("title", "日報").put("documentId", "id").put("revisionId", "r").put("comments", comments)
            .put("tabs", JSONArray().put(tab))
    }

    fun comment(on: String, text: String, vararg replies: String) {
        val at = Doc.of(json()).paragraphs.first { on in it.text }
        val id = "a${comments.length()}"
        fun post(by: String, words: String) = JSONObject().put("author", JSONObject().put("displayName", by)).put("content", words)
        anchors.put(id, JSONObject().put("ranges", JSONArray().put(JSONObject().put("startIndex", at.start).put("endIndex", at.end))))
        comments.put(JSONObject().put("anchorId", id).put("status", "OPEN").put("plainTextQuote", on).put("headPost", post("先生", text))
            .put("replies", JSONArray(replies.map { post("わたし", it) })))
    }

    private fun spot(index: Int): Pair<Int, Int> {
        var at = 1
        lines.forEachIndexed { i, line ->
            if (index < at + line.text.length + 1) return i to index - at
            at += line.text.length + 1
        }
        error("past the end: $index")
    }

    fun apply(requests: List<JSONObject>) {
        for (request in requests) {
            val kind = request.keys().next()
            val body = request.getJSONObject(kind)
            if (kind == "insertText") {
                val location = body.getJSONObject("location")
                assertEquals("t.0", location.getString("tabId"))
                val (i, c) = spot(location.getInt("index"))
                val line = lines.removeAt(i)
                lines.addAll(i, line.text.replaceRange(c, c, body.getString("text")).split("\n").map { line.copy(text = it) })
                continue
            }
            val range = body.getJSONObject("range")
            assertEquals("t.0", range.getString("tabId"))
            assertTrue(range.getInt("endIndex") > range.getInt("startIndex"))
            val (i, c) = spot(range.getInt("startIndex"))
            val (j, d) = spot(range.getInt("endIndex") - 1)
            if (kind == "deleteContentRange") {
                val whole = d == lines[j].text.length
                val rest = if (whole) lines[j + 1].text else lines[j].text.substring(d + 1)
                val merged = (if (whole && c == 0) lines[j + 1] else lines[i]).copy(text = lines[i].text.take(c) + rest)
                repeat((if (whole) j + 1 else j) - i + 1) { lines.removeAt(i) }
                lines.add(i, merged)
                continue
            }
            for (at in i..j) lines[at] = when (kind) {
                "updateParagraphStyle" -> lines[at].copy(style = body.getJSONObject("paragraphStyle").getString("namedStyleType"))
                "createParagraphBullets" -> lines[at].copy(bullet = true)
                "deleteParagraphBullets" -> lines[at].copy(bullet = false)
                else -> lines[at]
            }
        }
    }

    fun show() = lines.map {
        (mapOf("HEADING_3" to "### ", "HEADING_4" to "#### ")[it.style] ?: "") + (if (it.bullet) "・" else "") + it.text.replace("\u000b", "/")
    }
}

@RunWith(RobolectricTestRunner::class)
class DocTest {
    private val feel = "#### 【思ったこと・感じたこと】"
    private val ask = "#### 【質問など】"
    private fun doc() = FakeDoc(
        "決まりごと", "20261200より前は別の紙", "", "### 20261217", "0700 起床", feel, "・静かだった", ask, "",
        "### 20261215", "0800 起床")
    private val date = LocalDate.of(2026, 12, 18)
    private val day = listOf(
        Entry("w", DAY, "0700 起床"), Entry("b", DAY, "0900 読書会\n二章まで"), Entry("f", FEEL, "早起きは効く"),
        Entry("g", FEEL, "眠い"), Entry("q", ASK, "次は何章？"))
    private val shown = listOf(
        "### 20261218", "0700 起床", "0900 読書会/二章まで", feel, "・早起きは効く", "・眠い", ask, "次は何章？")

    private fun FakeDoc.publish(date: LocalDate, entries: List<Entry>, before: Map<String, String> = emptyMap()) =
        Doc.of(json()).plan(date, entries, before).also { apply(it.requests) }

    @Test fun aNewDayGoesAboveTheNewestInItsStyles() {
        val doc = doc()
        val old = doc.show()
        val plan = doc.publish(date, day)
        assertEquals(old.take(3) + shown + old.drop(3), doc.show())
        assertTrue(plan.rows.all { it.state == State.ADDED })
        for (before in listOf(plan.written, emptyMap())) { // Also when the answer to the first send was lost.
            val again = Doc.of(doc.json()).plan(date, day, before)
            assertEquals(0, again.requests.size)
            assertEquals(plan.written, again.written)
            assertTrue(again.rows.all { it.state == State.SAME })
        }
    }

    @Test fun aDayBetweenTwoOthersFindsItsPlace() {
        val doc = doc()
        doc.publish(LocalDate.of(2026, 12, 16), day.take(1))
        assertEquals(listOf(ask, "", "### 20261216", "0700 起床", feel, ask, "### 20261215", "0800 起床"), doc.show().drop(7))
    }

    @Test fun onlyWhatChangedIsTouchedAndNeverWhatPeopleEdited() {
        val doc = doc()
        val written = doc.publish(date, day).written
        val wake = doc.lines.indexOfFirst { it.text == "0700 起床" }
        doc.lines[wake] = doc.lines[wake].copy(text = "0700 起床（目覚ましなし）")
        doc.lines.add(doc.lines.indexOfFirst { it.text == "早起きは効く" } + 1, FakeDoc.Line("なぜ効くと思う？"))
        val plan = doc.publish(date, listOf(
            Entry("w", DAY, "0710 起床"), Entry("n", DAY, "0830 散歩"), Entry("b", DAY, "0900 読書会\n三章まで"),
            Entry("f", FEEL, "早起きは効く"), Entry("h", FEEL, "次は昼に"), Entry("q", ASK, "次は何章？")), written)
        assertEquals(setOf("w"), plan.kept)
        assertEquals("0700 起床", plan.written["w"])
        assertEquals(listOf(
            "### 20261218", "0700 起床（目覚ましなし）", "0830 散歩", "0900 読書会/三章まで", feel, "・早起きは効く", "・次は昼に",
            "なぜ効くと思う？", ask, "次は何章？"), doc.show().subList(3, 13))
        assertEquals(
            listOf(State.THEIRS, State.ADDED, State.CHANGED, State.SAME, State.ADDED, State.THEIRS, State.REMOVED, State.SAME),
            plan.rows.map { it.state })
        assertEquals("w", editedInto("0700 起床（目覚ましなし）", plan.written.filterKeys { it in plan.kept }))
    }

    @Test fun aDayBegunByHandIsAddedToInOrderOfTime() {
        val doc = doc()
        val old = LocalDate.of(2026, 12, 15)
        doc.publish(old, listOf(
            Entry("a", DAY, "0730 散歩"), Entry("b", DAY, "0900 読書会"), Entry("w", DAY, "0800 起床"), Entry("f", FEEL, "良い日")))
        assertEquals(listOf("### 20261215", "0730 散歩", "0800 起床", "0900 読書会", feel, "・良い日"), doc.show().drop(9))
        doc.lines.add(12, FakeDoc.Line("0830–0850 掃除"))
        doc.publish(old, listOf(Entry("h", DAY, "（終日）祝日"), Entry("c", DAY, "0840 電話"), Entry("s", DAY, "5,000歩歩いた")))
        assertEquals(
            listOf("（終日）祝日", "0730 散歩", "0800 起床", "0830–0850 掃除", "0840 電話", "0900 読書会", "5,000歩歩いた", feel),
            doc.show().subList(10, 18))
    }

    @Test fun anyChangeOfTheAppEndsInWhatTheAppShows() {
        val random = Random(7)
        val words = listOf("起床", "𠮟られた", "読書会", "図鑑🐢", "図鑑🐇", "大掃除")
        val parts = listOf(DAY, DAY, DAY, FEEL, FEEL, ASK)
        repeat(300) {
            val doc = doc()
            val old = doc.show()
            var written = emptyMap<String, String>()
            repeat(4) {
                val lines = (0..5).filter { random.nextInt(3) > 0 }.map { Entry("k$it", parts[it], (if (parts[it] == DAY) "0${it}00 " else "") + words.random(random) + it + random.nextInt(2)) }
                val plan = doc.publish(date, lines, written)
                written = plan.written
                fun of(part: Doc.Part, mark: String = "") = lines.filter { it.part == part }.map { mark + it.text }
                assertEquals(plan.rows.filter { it.state != State.REMOVED }.map { it.text }, lines.map { it.text })
                if (lines.isEmpty() && doc.show() == old) return@repeat
                assertEquals(
                    old.take(3) + "### 20261218" + of(DAY) + feel + of(FEEL, "・") + ask + of(ASK) + old.drop(3), doc.show())
            }
        }
    }

    @Test fun aLineMovesOnlyWhenItsTimeWasPutRight() {
        val doc = doc()
        val written = doc.publish(date, listOf(Entry("a", DAY, "0800 散歩"), Entry("b", DAY, "0900 読書会"))).written
        assertEquals(0, Doc.of(doc.json()).plan(date, listOf(Entry("b", DAY, "0900 読書会"), Entry("a", DAY, "0800 散歩")), written).requests.size)
        doc.publish(date, listOf(Entry("b", DAY, "0900 読書会"), Entry("a", DAY, "1000 散歩")), written)
        assertEquals(listOf("### 20261218", "0900 読書会", "1000 散歩", feel), doc.show().subList(3, 7))
    }

    @Test fun adviceIsFoundUnderItsLine() {
        val doc = doc()
        doc.comment("静かだった", "何が静かにした？", "雪")
        doc.comment("【質問など】", "質問がない日も書こう")
        val read = Doc.of(doc.json())
        val rows = read.plan(LocalDate.of(2026, 12, 17), emptyList(), emptyMap()).rows
        assertEquals(listOf("0700 起床", "静かだった", ""), rows.map { it.text })
        assertEquals(listOf("何が静かにした？", "雪"), rows[1].threads.single().posts.map { it.text })
        assertEquals(listOf(LocalDate.of(2026, 12, 17)), read.advisedDates())
    }

    @Test fun linesGoBothWaysUnchanged() {
        val start = date.atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli()
        for (text in listOf("1440–1520 会議", "1041 起床", "1200-1300 散歩")) {
            val (at, words) = lineOf(text, start)
            val note = Note(1, at!!, NoteKind.DID, words)
            assertEquals(text, diaryOf(date, start, start + 86_400_000, Traces(notes = listOf(note))).entries().first().text)
        }
        assertEquals(null to "図鑑を読んだ", lineOf("図鑑を読んだ", start))
        assertEquals("ごろ 散歩", lineOf("1846ごろ 散歩", start).second)
    }

    @Test fun aLongEntryOfFeelingsIsAListWithOneBulletEach() {
        val diary = diaryOf(date, 0, 1, Traces(notes = listOf(Note(5, 0, NoteKind.FEEL, "一つ\n\n二つ"))))
        assertEquals(listOf("note:5:0" to "一つ", "note:5:1" to "二つ"), diary.entries().map { it.key to it.text })
    }
}
