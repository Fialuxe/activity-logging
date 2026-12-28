// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.graphics.Bitmap
import android.net.Uri
import androidx.compose.runtime.Composable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onRoot
import com.github.takahirom.roborazzi.captureRoboImage
import io.github.fialuxe.activitylog.ui.AppsScreen
import io.github.fialuxe.activitylog.ui.AppsState
import io.github.fialuxe.activitylog.ui.DocActions
import io.github.fialuxe.activitylog.ui.DocScreen
import io.github.fialuxe.activitylog.ui.DocState
import io.github.fialuxe.activitylog.ui.ActivityLogTheme
import io.github.fialuxe.activitylog.ui.DayScreen
import io.github.fialuxe.activitylog.ui.DayState
import io.github.fialuxe.activitylog.ui.CalendarChoice
import io.github.fialuxe.activitylog.ui.DiaryActions
import io.github.fialuxe.activitylog.ui.DiaryScreen
import io.github.fialuxe.activitylog.ui.DiaryState
import io.github.fialuxe.activitylog.ui.Extra
import io.github.fialuxe.activitylog.ui.Frame
import io.github.fialuxe.activitylog.ui.Notice
import io.github.fialuxe.activitylog.ui.SettingsScreen
import io.github.fialuxe.activitylog.ui.SettingsState
import io.github.fialuxe.activitylog.ui.Setup
import io.github.fialuxe.activitylog.ui.Tab
import java.time.LocalDate
import java.time.ZoneId
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Draws the screens with an invented day. Saved to app/build/screens. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], qualifiers = "ja-w411dp-h1420dp-420dpi")
class ScreenshotTest {
    @get:Rule val compose = createComposeRule()

    private val date = LocalDate.of(2026, 12, 18)
    private val start = date.atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli()

    private fun day(nowMinute: Int): Day {
        val plan = """
            0:04 Edge 22; 0:27 Slack 3; 0:31 YouTube 41; 1:13 Edge 9; 7:12 時計 1; 7:14 Edge 13; 7:29 Gmail 4
            7:34 LINE 3; 8:21 Spotify 2; 8:24 Edge 17; 8:42 Slack 5; 9:55 Slack 2; 10:31 Muse 12; 10:44 Slack 3
            12:02 Edge 28; 12:31 LINE 6; 12:38 メルカリ 11; 12:50 Muse 8; 14:06 Slack 2; 14:40 カメラ 1; 15:17 Gmail 3
            16:22 Muse 19; 16:42 Claude 14; 17:51 マップ 6; 18:03 Spotify 1; 18:05 Edge 33; 19:10 PayPay 1; 19:44 LINE 9
            20:15 YouTube 52; 21:08 Edge 21; 21:30 Muse 26; 21:58 Claude 11; 22:20 Edge 71; 23:32 LINE 4; 23:37 Edge 20
        """.trimIndent().split(';', '\n').map { it.trim() }.map { it.split(' ') }
        val sessions = plan.map { (time, app, length) ->
            val (hour, minute) = time.split(':').map(String::toInt)
            val from = start + (hour * 60 + minute) * 60_000L
            Session(app, from, from + length.toInt() * 60_000L)
        }.filter { it.endMs <= start + nowMinute * 60_000L }
        return Day(start, start + 86_400_000L, sessions, unlocks = sessions.size + 9)
    }

    private fun shoot(name: String, dark: Boolean = false, content: @Composable () -> Unit) {
        compose.setContent { ActivityLogTheme(dark, content) }
        compose.onRoot().captureRoboImage("build/screens/$name.png")
    }

    private fun state(nowMinute: Int, notice: Notice? = null) = DayState(
        date, if (nowMinute < 1440) date else date.plusDays(1), start + nowMinute * 60_000L, day(nowMinute),
        lastSentMs = start + (nowMinute - 12) * 60_000L, notice = notice)

    @Test fun fullDay() = shoot("day") { Phone { DayScreen(state(1440), {}, {}) } }

    @Test fun fullDayDark() = shoot("day-dark", dark = true) { Phone { DayScreen(state(1440), {}, {}) } }

    @Test fun afternoonWithNotice() = shoot("today") {
        Phone { DayScreen(state(980, Notice("mac-home から26時間以上届いていません", null)), {}, {}) }
    }

    @Test @Config(qualifiers = "ja-w360dp-h720dp-420dpi", fontScale = 1.3f)
    fun smallPhoneLargeText() = shoot("small") { Phone { DayScreen(state(1440), {}, {}) } }

    @Test fun firstRun() = shoot("settings") {
        SettingsScreen(SettingsState(false, false, extras(false), emptyList(), null, "", "android", false), {}, {}, {}, { _, _ -> }, {}, {}, {}, { _, _, _ -> }, {})
    }

    @Test fun connectedDark() = shoot("settings-dark", dark = true) {
        SettingsScreen(
            SettingsState(true, true, extras(true), calendars(), "設定済み。引っ越したら、新しい家で押してください。", "https://activity-log.example.workers.dev", "android", true, result = "つながりました" to true),
            {}, {}, {}, { _, _ -> }, {}, {}, {}, { _, _, _ -> }, {})
    }

    @Test fun documentDay() = shoot("doc") { Shared() }

    @Test fun documentDark() = shoot("doc-dark", dark = true) { Shared() }

    @Test @Config(qualifiers = "ja-w360dp-h720dp-420dpi", fontScale = 1.3f)
    fun documentSmall() = shoot("doc-small") { Shared() }

    @Test fun documentUnconnected() = shoot("doc-connect") {
        Frame(Tab.DOC, {}, {}) { DocScreen(DocState(date, date, connected = false), DocActions()) }
    }

    /** Most sent this morning; since then both sides have gone on. */
    @Composable private fun Shared() {
        val diary = diary()
        val entries = diary.entries()
        val doc = FakeDoc("### 20261216", "0800 起床")
        fun read() = Doc.of(doc.json())
        val before = read().plan(date, entries.filter { it.text.take(4) < "1430" || it.part != Doc.Part.DAY }.map {
            if ("研究室" in it.text) it.copy(text = "1300 ミーティング") else it }, emptyMap()).also { doc.apply(it.requests) }.written
        doc.lines.add(doc.lines.indexOfFirst { "ミーティング" in it.text } + 1, FakeDoc.Line("1400–1420 発表の練習"))
        doc.comment("朝食", "時間がなかったのは、起きた時刻のせい？　それとも起きてからの使い方？", "起きてからです。30分スマホを見ていました")
        doc.comment("帰り道", "いい発見。歩く日と歩かない日で、書いた量を比べてみましょう。")
        doc.comment("0800 起床", "続いていますね")
        val (held, wanted) = entries.partition { it.isPrivate() }
        val plan = read().plan(date, wanted, before)
        Frame(Tab.DOC, {}, {}) {
            DocScreen(DocState(date, date, true, DocPage(read(), diary, plan, plan.rows, held, wanted)), DocActions())
        }
    }

    @Test fun namedApps() = shoot("apps") {
        val day = day(1440)
        AppsScreen(
            AppsState(day.apps.map { it.copy(durationMs = it.durationMs * 5) }, setOf("Muse"),
                diaryOf(date, start, start + 86_400_000L, Traces(phone = day, namedApps = setOf("Muse"))).facts.first().sentence), { _, _ -> }, {})
    }

    @Test fun writtenDay() = shoot("diary") { Written(diary()) }

    @Test fun diaryDark() = shoot("diary-dark", dark = true) { Written(diary()) }

    @Test fun emptyDiary() = shoot("diary-empty") { 
        Written(
            diaryOf(date, start, start + 86_400_000L, Traces()),
            Setup("日報を埋めるには、許可が要ります", "まだ読めないもの：外出・移動・帰宅、予定・睡眠・PC、歩数と移動手段、写真、通話", "許可する", {}, {}))
    }

    @Test @Config(qualifiers = "ja-w360dp-h720dp-420dpi", fontScale = 1.3f)
    fun smallDiary() = shoot("diary-small") { Written(diary()) }

    @Composable private fun Phone(content: @Composable () -> Unit) = Frame(Tab.PHONE, {}, {}, content)

    @Composable private fun Written(diary: Diary, setup: Setup? = null) = Frame(Tab.DIARY, {}, {}) {
        DiaryScreen(DiaryState(date, date.plusDays(1), diary, setup = setup), DiaryActions(thumbnail = { uri ->
            Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888).apply { eraseColor(uri.toString().toLong().toInt()) }
        }))
    }

    private fun extras(allowed: Boolean) = listOf(
        "外出・移動・帰宅" to "「常に許可」を選んでください。サーバーへ送るのは場所の名前だけで、座標は送りません。",
        "予定・睡眠・PC" to "スマホに同期しているカレンダーから読みます。", "歩数と移動手段" to "Androidが数えた値を読みます。",
        "写真" to "その日に撮った写真を並べます。送りません。", "通話" to "30秒以上の通話の相手と長さです。送りません。",
    ).map { (name, why) -> Extra(name, why, allowed) {} }

    private fun diary(): Diary {
        fun at(hhmm: Int) = start + (hhmm / 100 * 60 + hhmm % 100) * 60_000L
        val home = Place(1, "家", 0.0, 0.0, home = true)
        val campus = Place(2, "大学", 1.0, 1.0)
        val colours = listOf(0xFF8FA7B8, 0xFFC98F6B, 0xFF6F8B6A, 0xFFD8C39A)
        return diaryOf(date, start, start + 86_400_000L, Traces(
            calendar = listOf(
                CalendarEntry("Sleep", at(150), at(912), description = "Asleep: 6h 58m"),
                CalendarEntry("研究室ミーティング", at(1300), at(1400)),
                CalendarEntry(
                    "19:40–20:52（72分）Claude Code / zukan", at(1940), at(2052),
                    description = "20:50 結果：図鑑のページを五十音順に並べた\nactivity-log:mac-home:2026-12-18"),
                CalendarEntry(
                    "20:55–21:20（25分）Google Chrome ⇄ Windows Terminal", at(2055), at(2120), description = "activity-log:win-home:2026-12-18")),
            projects = mapOf("zukan" to "図鑑アプリづくり"),
            moves = listOf(
                Move(start - 9_000_000, true, home), Move(at(1142), false, home), Move(at(1231), true, campus),
                Move(at(1805), false, campus), Move(at(1858), true, home)),
            modes = listOf(ModeChange(at(1142), Mode.WALK), ModeChange(at(1155), Mode.VEHICLE), ModeChange(at(1223), Mode.WALK)),
            notes = listOf(
                Note(1, at(1010), NoteKind.DID, "朝食。時間がなくて軽く"),
                Note(2, at(1430), NoteKind.GOOD, "先に結論から話したら、10分早く終わった"),
                Note(3, at(1640), NoteKind.FIX, "通知を見たあと、戻るのに20分かかった"),
                Note(4, at(2130), NoteKind.FEEL, "帰り道の空気が冷たくて、頭がすっきりした。歩く日はよく書ける。"),
                Note(5, at(2140), NoteKind.ASK, "午後の集中を、朝と同じにするには？")),
            photos = colours.mapIndexed { index, colour -> Photo(at(1818) + index * 60_000L, Uri.parse("$colour")) },
            plays = listOf(Play("p", "Morning Session", at(900), at(930), false)),
            steps = 7412, phone = day(1440)))
    }

    private fun calendars() = listOf("自分の予定" to true, "睡眠" to true, "研究室の共有カレンダー" to false)
        .mapIndexed { index, (name, used) ->
            CalendarChoice(DeviceCalendar(index.toLong(), name, "me@example.com", name, used), used, records = index == 1, readable = index < 2)
        }
}
