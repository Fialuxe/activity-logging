// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import io.github.fialuxe.activitylog.Doc.State
import java.time.LocalDate
import java.time.ZoneId
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class DocSyncTest {
    private val store = DiaryStore(ApplicationProvider.getApplicationContext<Context>(), null)
    private val sync = DocSync(store)
    private val date = LocalDate.of(2026, 12, 18)
    private val start = date.atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli()
    private val end = start + 86_400_000
    private fun at(hhmm: Int) = start + (hhmm / 100 * 60 + hhmm % 100) * 60_000L
    private val doc = FakeDoc("決まりごと", "### 20261217", "0700 起床")
    private var calls = listOf(Call(at(1200), "母", 300_000))
    private var steps: Int? = 5000
    private var today = date

    @After fun close() = store.close()

    private fun diary() = diaryOf(date, start, end, Traces(
        calls = calls, steps = steps, notes = store.notes(start, end), edits = store.edits(start, end)))
    private fun page() = sync.page(Doc.of(doc.json()), diary(), today)
    private fun send() = page().let { doc.apply(it.plan.requests); sync.sent(it) }
    private fun day() = doc.show().drop(1).takeWhile { it != "### 20261217" }
    private fun note(id: Long, hhmm: Int, text: String, kind: NoteKind = NoteKind.DID) = store.save(Note(id, at(hhmm), kind, text))
    private fun settled() = page().let { assertEquals(emptyList<Doc.Row>(), it.changes); assertEquals(emptyList<Doc.Row>(), it.theirs) }

    @Test fun onlyTickedLinesGoOut() {
        note(1, 900, "散歩")
        assertEquals(listOf("1200 母と5分電話した"), page().held.map { it.text })
        send()
        assertEquals(listOf("### 20261218", "0900 散歩", "5,000歩歩いた", "#### 【思ったこと・感じたこと】", "#### 【質問など】"), day())
        settled()
        store.tick(date, "fact:歩数", false)
        store.tick(date, "call:${at(1200)}", true)
        send()
        assertEquals(listOf("0900 散歩", "1200 母と5分電話した"), day().subList(1, 3))
        settled()
    }

    @Test fun whatThePhoneForgetsStaysInTheDocument() {
        send()
        steps = null
        today = date.plusDays(20)
        settled()
        // But what the owner deletes goes.
        note(1, 900, "散歩")
        send()
        note(1, 900, "")
        send()
        assertEquals("5,000歩歩いた", day()[1])
        settled()
    }

    @Test fun whatIsWrittenInTheDocumentComesIntoTheApp() {
        note(1, 900, "散歩")
        note(2, 2100, "静かだった\n眠い", NoteKind.FEEL)
        send()
        fun edit(from: String, to: String) { doc.lines.replaceAll { if (it.text == from) it.copy(text = to) else it } }
        fun below(line: String, text: String) = doc.lines.add(doc.lines.indexOfFirst { it.text == line } + 1, FakeDoc.Line(text))
        edit("0900 散歩", "0900 散歩と買い物")
        edit("5,000歩歩いた", "5,000歩も歩いた")
        below("0900 散歩と買い物", "1440–1520 会議")
        below("1440–1520 会議", "1846ごろ 風呂")
        below("静かだった", "雪のせい？")
        val before = doc.show()
        assertEquals(5, page().theirs.size)
        sync.takeIn(page())

        val diary = diary()
        assertEquals(
            listOf("0900 散歩と買い物", "1200 母と5分電話した", "1440 –1520 会議", "1846 ごろ 風呂"),
            diary.lines.filter { it.timed }.map { "${hhmm(it.atMs)} ${it.text}" })
        assertEquals("静かだった\n雪のせい？\n眠い", diary.feelings.single().text)
        settled()
        send()
        assertEquals(before, doc.show()) // Nothing goes back differently.

        // From then on it is one line, wherever it is changed next.
        val meeting = diary.lines.first { "会議" in it.text }.note!!
        store.save(meeting.copy(text = "–1530 会議"))
        send()
        assertTrue("1440–1530 会議" in day() && "1440–1520 会議" !in day())
        store.save(diary.feelings.single().copy(text = "静かだった\n雪のせい\n眠い"))
        send()
        assertTrue("雪のせい" in day() && "雪のせい？" !in day())
        settled()
    }

    @Test fun aLineTakenOutInTheDocumentDoesNotReturn() {
        note(1, 900, "散歩")
        send()
        doc.lines.removeAll { it.text == "0900 散歩" }
        settled()
        note(3, 1000, "掃除")
        send()
        assertTrue("0900 散歩" !in day() && "1000 掃除" in day())
    }

    @Test fun anOldDayFromTheDocumentCanBeReadAndTakenIn() {
        calls = emptyList()
        steps = null
        doc.lines.add(1, FakeDoc.Line("20261218", "HEADING_3"))
        doc.lines.add(2, FakeDoc.Line("0800 起床"))
        doc.lines.add(3, FakeDoc.Line("よく寝た"))
        assertTrue(page().rows.all { it.state == State.THEIRS })
        sync.takeIn(page())
        assertEquals(listOf("起床", "よく寝た"), diary().lines.map { it.text })
        settled()
    }
}
