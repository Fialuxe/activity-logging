// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import androidx.compose.runtime.Composable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onRoot
import com.github.takahirom.roborazzi.captureRoboImage
import io.github.fialuxe.activitylog.ui.ActivityLogTheme
import io.github.fialuxe.activitylog.ui.DayScreen
import io.github.fialuxe.activitylog.ui.DayState
import io.github.fialuxe.activitylog.ui.Notice
import io.github.fialuxe.activitylog.ui.SettingsScreen
import io.github.fialuxe.activitylog.ui.SettingsState
import java.time.LocalDate
import java.time.ZoneId
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Draws the screens with an invented day. Saved to app/build/screens. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], qualifiers = "ja-w411dp-h1080dp-420dpi")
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

    @Test fun fullDay() = shoot("day") { DayScreen(state(1440), {}, {}, {}) }

    @Test fun fullDayDark() = shoot("day-dark", dark = true) { DayScreen(state(1440), {}, {}, {}) }

    @Test fun afternoonWithNotice() = shoot("today") {
        DayScreen(state(980, Notice("mac-home から26時間以上届いていません", null)), {}, {}, {})
    }

    @Test @Config(qualifiers = "ja-w360dp-h720dp-420dpi", fontScale = 1.3f)
    fun smallPhoneLargeText() = shoot("small") { DayScreen(state(1440), {}, {}, {}) }

    @Test fun firstRun() = shoot("settings") {
        SettingsScreen(SettingsState(false, false, "", "android", false), {}, {}, {}, { _, _, _ -> }, {})
    }

    @Test fun connectedDark() = shoot("settings-dark", dark = true) {
        SettingsScreen(
            SettingsState(true, true, "https://activity-log.example.workers.dev", "android", true, result = "つながりました" to true),
            {}, {}, {}, { _, _, _ -> }, {})
    }
}
