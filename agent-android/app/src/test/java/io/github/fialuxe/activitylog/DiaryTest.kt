// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import java.time.LocalDate
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Test

class DiaryTest {
    private val zone = ZoneId.systemDefault()
    private val date = LocalDate.of(2026, 12, 18)
    private val start = date.atStartOfDay(zone).toInstant().toEpochMilli()
    private val end = start + 86_400_000L
    private fun at(hhmm: Int) = start + (hhmm / 100 * 60 + hhmm % 100) * 60_000L
    private val home = Place(1, "家", 0.0, 0.0, home = true)
    private val campus = Place(2, "大学", 1.0, 1.0)

    private fun lines(traces: Traces) = diaryOf(date, start, end, traces).lines.map { "${hhmm(it.atMs)} ${it.text}" }

    @Test fun readsLikeTheOwnersReport() {
        val sleep = "Asleep: 7h 10m (efficiency 98%)\nSleep session: x"
        val diary = diaryOf(date, start, end, Traces(
            calendar = listOf(
                CalendarEntry("大掃除", start, end, allDay = true),
                CalendarEntry("Sleep", at(30), at(800), description = sleep),
                CalendarEntry("読書会", at(1615), at(1745)), CalendarEntry("読書会", at(1615), at(1745)),
                CalendarEntry("13:08–13:38（30分）Unity", at(1308), at(1338), description = "--\nmeta:\nactivity-log:mac-home:2026-12-18"),
                CalendarEntry("13:00–13:40（40分）Edge", at(1300), at(1340), description = "activity-log:android:2026-12-18")),
            moves = listOf(
                Move(start - 9_000_000, true, home), Move(at(1510), false, home), Move(at(1555), true, campus),
                Move(at(1810), false, campus), Move(at(1900), true, home)),
            modes = listOf(ModeChange(at(1510), Mode.WALK), ModeChange(at(1525), Mode.VEHICLE)),
            notes = listOf(
                Note(1, at(2000), NoteKind.DID, "昼寝"), Note(2, at(2100), NoteKind.GOOD, "早めに始めた"),
                Note(3, at(2200), NoteKind.FEEL, "静かな日だった"), Note(4, at(2210), NoteKind.ASK, "次は何を減らす？")),
            steps = 6204)).text(zone)
        assertEquals(
            """
            ### 20261218
            （終日）大掃除
            0030 睡眠
            0800 起床（睡眠 7時間10分）
            1308 PCでUnityを30分使った
            1510 外出
            1555 大学に着いた（移動 45分：乗り物30分・徒歩15分）
            1615 読書会
            1810 大学を出た（滞在 2時間15分）
            1900 帰宅（移動 50分）
            2000 昼寝
            2100 良かった点：早めに始めた
            6,204歩歩いた
            #### 【思ったこと・感じたこと】
            静かな日だった
            #### 【質問など】
            次は何を減らす？
            """.trimIndent().replace("\n", "\n\n"), diary)
    }

    @Test fun railFollowsTheMoves() {
        val diary = diaryOf(date, start, end, Traces(
            moves = listOf(Move(start - 1, true, home), Move(at(1200), false, home), Move(at(1300), true, campus)),
            notes = listOf(900, 1230, 1400).map { Note(it.toLong(), at(it), NoteKind.DID, "x") }))
        assertEquals(Where.HOME, diary.opening)
        assertEquals(
            listOf(Where.HOME, Where.MOVING, Where.MOVING, Where.OUT, Where.OUT), diary.lines.map { it.where })
    }

    @Test fun wakingIsGuessedOnlyWithoutATracker() {
        fun use(from: Long, to: Long) = Session("Edge", from, to)
        val night = listOf(use(at(100), at(210)), use(at(940), at(950)), use(at(1500), at(1510)))
        assertEquals(listOf("0940 起床（推定）"), lines(Traces(night = night)))
        assertEquals(
            listOf("0900 起床（睡眠 5時間）"),
            lines(Traces(night = night, calendar = listOf(
                CalendarEntry("Sleep", start - 1, at(900), description = "Asleep: 5h 0m")))))
    }

    @Test fun anEventNamedSleepIsAnEvent() =
        assertEquals(listOf("1300 Sleep"), lines(Traces(calendar = listOf(CalendarEntry("Sleep", at(1300), at(1400))))))

    @Test fun aLineMaySayItsTime() {
        assertEquals(at(1530) to "休憩", writtenTime("1530 休憩", start))
        assertEquals(at(930) to "起きた", writtenTime(" 09:30　起きた", start))
        assertEquals(null, writtenTime("休憩", start))
        // Added to a past day without a time: last, and with none shown.
        val late = timeOfNew(start, end, end + 9_000_000)
        val diary = diaryOf(date, start, end, Traces(notes = listOf(Note(1, late, NoteKind.DID, "よく寝た"))))
        assertEquals("よく寝た", diary.text(zone).split("\n\n")[1])
    }

    @Test fun whatTheOwnerPutRightStays() {
        val traces = Traces(
            calendar = listOf(CalendarEntry("読書会", at(1600), at(1700)), CalendarEntry("掃除", at(1800), at(1900))),
            moves = listOf(Move(start - 1, true, home), Move(at(1200), false, home), Move(at(1300), true, campus)))
        val lines = diaryOf(date, start, end, traces).lines
        val edits = mapOf(lines[2].key to Edit(at(1100), "読書会は延期"), lines[3].key to Edit(at(1800), ""))
        assertEquals(
            listOf("1100 読書会は延期", "1200 外出", "1300 大学に着いた（移動 1時間）"), lines(traces.copy(edits = edits)))
        // The phone's own wording may change; the line is still the same one.
        val renamed = traces.copy(moves = traces.moves.dropLast(1) + Move(at(1300), true, campus.copy(name = "図書館")))
        assertEquals(lines[1].key, diaryOf(date, start, end, renamed).lines[1].key)
    }

    @Test fun changingOnlyThePlaceNameRenamesThePlace() {
        val arrival = Line(at(1300), "大学に着いた（移動 1時間）", "move:1", place = campus, name = "大学")
        assertEquals("図書館", renamed(arrival, "図書館に着いた（移動 1時間）"))
        assertEquals(null, renamed(arrival, "図書館で勉強"))
        assertEquals(null, renamed(arrival, "大学に着いた（移動 1時間）"))
        assertEquals(null, renamed(Line(at(1200), "外出", "move:2", place = home, name = "家"), "散歩"))
        val work = Line(at(900), "AIと開発（zukan）に30分取り組んだ", "pc:1", project = "zukan", name = "開発（zukan）")
        assertEquals("図鑑づくり", renamed(work, "AIと図鑑づくりに30分取り組んだ"))
        assertEquals(null, renamed(work, "図鑑づくりに30分取り組んだ"))
        assertEquals(null, renamed(work.copy(project = null), "AIと図鑑づくりに30分取り組んだ"))
    }

    @Test fun phoneUseSaysWhatWasDoneNotInWhichApp() {
        var from = at(900)
        fun use(app: String, minutes: Int) = Session(app, from, from + minutes * 60_000L).also { from = it.endMs }
        fun phone(vararg uses: Session, named: Set<String> = emptySet()) =
            diaryOf(date, start, end, Traces(phone = Day(start, end, uses.toList(), 0), namedApps = named)).text(zone).split("\n\n")[1]
        assertEquals(
            "スマホを2時間5分使った（AIとの会話 1時間10分、連絡 25分、調べもの 20分など）",
            phone(use("Claude", 40), use("Slack", 15), use("ChatGPT", 30), use("LINE", 10), use("Edge", 20), use("ひみつ", 10)))
        assertEquals("スマホを30分使った", phone(use("ひみつ", 30)))
        // Named by the owner: always there, however short, and no longer part of what it was in.
        assertEquals(
            "スマホを44分使った（AIとの会話 30分、Slack 12分、ひみつ 2分）",
            phone(use("Claude", 30), use("Slack", 12), use("ひみつ", 2), named = setOf("Slack", "ひみつ")))
        assertEquals("書きもの", doingIn("Google Docs"))
        assertEquals("行き方の確認", doingIn("Google Maps"))
        assertEquals(null, doingIn("Online"))
    }

    @Test fun computerUseReadsAsASentence() {
        fun pc(title: String) = lines(Traces(calendar = listOf(CalendarEntry(
            "09:00–09:47（47分）$title", at(900), at(947), description = "activity-log:win-home:2026-12-18")))).single()
        assertEquals("0900 PCで調べものとプログラミングを47分した", pc("Google Chrome ⇄ Windows Terminal"))
        assertEquals("0900 PCで調べものを47分した（地図の作り方）", pc("Edge / 地図の作り方 — 続き"))
        assertEquals("0900 AIと開発（zukan）に47分取り組んだ", pc("Claude Code / zukan — 直して"))
    }

    @Test fun settingTheHomeIsNoReturn() {
        val diary = diaryOf(date, start, end, Traces(
            moves = listOf(Move(at(700), true, home)), notes = listOf(Note(1, at(900), NoteKind.DID, "朝食"))))
        assertEquals(listOf("朝食" to Where.HOME), diary.lines.map { it.text to it.where })
    }

    @Test fun claudeCodeIsALinePerStretchOfWorkWithoutItsPrompts() {
        fun block(from: Int, to: Int, title: String, result: String = "") = CalendarEntry(
            title, at(from), at(to), description = "$title\n$result\n--\nactivity-log:mac-home:2026-12-18")
        val diary = diaryOf(date, start, end, Traces(calendar = listOf(
            block(900, 1000, "09:00–10:00（60分）Claude Code / 地図 — 直して / もう一度 — 頼む", "10:00 結果：調べた"),
            block(1020, 1030, "10:20–10:30（10分）Claude Code / 地図 — # 指示", "10:30 結果：矢印の向きを直した"),
            block(1040, 1110, "10:40–11:10（30分）Claude Code / 図鑑 — 続き"),
            block(1120, 1140, "11:20–11:40（20分）Claude Code / 地図", "11:40 結果：Fix the arrow"),
            block(1300, 1330, "13:00–13:30（30分）Claude Code / 地図 — 午後の分"),
            block(1335, 1340, "13:35–13:40（5分）Claude Code"),
            block(1400, 1430, "14:00–14:30（30分）Unity"),
            CalendarEntry("Claude Code 勉強会", at(1600), at(1700))), projects = mapOf("地図" to "地図づくり")))
        assertEquals(
            listOf(
                "0900 AIと地図づくりに1時間10分取り組んだ。矢印の向きを直した", "1040 AIと開発（図鑑）に30分取り組んだ",
                "1120 AIと地図づくりに20分取り組んだ", "1300 AIと地図づくりに30分取り組んだ", "1400 PCでUnityを30分使った",
                "1600 Claude Code 勉強会"),
            diary.lines.map { "${hhmm(it.atMs, zone)} ${it.text}" })
    }
}
