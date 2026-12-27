// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.Manifest.permission.READ_CALENDAR
import android.app.AppOpsManager
import android.app.job.JobScheduler
import android.database.sqlite.SQLiteDatabase
import android.os.Process
import android.provider.CalendarContract
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ActivityScenario
import java.time.LocalDate
import java.time.ZoneId
import java.util.concurrent.CopyOnWriteArrayList
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], qualifiers = "ja-w411dp-h1080dp")
class MainActivityTest {
    @get:Rule val compose = createEmptyComposeRule()
    private val app = RuntimeEnvironment.getApplication()
    private val job get() = app.getSystemService(JobScheduler::class.java).getPendingJob(1)

    @Test fun firstLaunchAsksForWhatIsMissingAndSchedulesNothing() {
        usageAccess(AppOpsManager.MODE_IGNORED)
        ActivityScenario.launch(MainActivity::class.java).use {
            compose.onNodeWithText("送り先").assertExists()
            compose.onNodeWithText("‹ 戻る").performClick()
            compose.onNodeWithText("! 使ったアプリを読む許可がありません").assertExists()
        }
        assertNull(job)
    }

    @Test fun onceSetUpItShowsTheDayAndSchedulesOneJob() {
        usageAccess(AppOpsManager.MODE_ALLOWED)
        Settings(app).apply {
            endpoint = "https://127.0.0.1:1"
            token = "secret"
            lastSuccessMs = System.currentTimeMillis()
        }
        ActivityScenario.launch(MainActivity::class.java).use {
            compose.waitUntil(5_000) { compose.onAllNodesWithTextCount("【質問など】") == 1 }
            // A diary nothing may fill says so, until told not to.
            compose.onNodeWithText("まだ読めないもの：外出・移動・帰宅、予定・睡眠・PC、歩数と移動手段、写真、通話").assertExists()
            compose.onNodeWithText("今後は出さない").performClick()
            compose.waitUntil(5_000) { compose.onAllNodesWithTextCount("許可する") == 0 }
            compose.onNodeWithText("スマホ").performClick()
            compose.waitUntil(5_000) { compose.onAllNodesWithTextCount("スマホを使っていた時間") == 1 }
            compose.onNodeWithText("今日").assertExists()
        }
        assertEquals(3 * 3_600_000L, job!!.intervalMillis)
    }

    /** The phone lists the sleep calendar but holds none of its events, and it is hidden. */
    @Test fun sleepArrivesFromGoogleThroughTheServer() {
        usageAccess(AppOpsManager.MODE_ALLOWED)
        shadowOf(app).grantPermissions(READ_CALENDAR)
        val db = SQLiteDatabase.create(null)
        db.execSQL("""CREATE TABLE calendars (_id INTEGER, calendar_displayName TEXT, account_name TEXT,
            ownerAccount TEXT, account_type TEXT, visible INTEGER)""")
        db.execSQL("CREATE TABLE events (_id INTEGER, calendar_id INTEGER)")
        db.execSQL("INSERT INTO calendars VALUES (1, 'Sleep', 'me', 'sleep@example.com', 'com.google', 0)")
        TraceReaderTest.Store.db = db
        Robolectric.setupContentProvider(TraceReaderTest.Store::class.java, CalendarContract.AUTHORITY)
        val midnight = LocalDate.now().atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli()
        val asked = CopyOnWriteArrayList<String>()
        val http = MockWebServer()
        http.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path != "/calendar") return MockResponse().setBody("{}")
                asked += request.body.readUtf8()
                return MockResponse().setBody("""{"calendars":[{"id":"sleep@example.com","events":[{"title":"Nap",
                    "start_ms":$midnight,"end_ms":${midnight + 4_860_000},"all_day":false,
                    "description":"Asleep: 1h 16m"}]}]}""")
            }
        }
        http.start()
        Settings(app).apply {
            endpoint = "http://127.0.0.1:${http.port}"
            token = "secret"
            lastSuccessMs = System.currentTimeMillis()
        }
        ActivityScenario.launch(MainActivity::class.java).use {
            compose.waitUntil(10_000) { compose.onAllNodesWithTextCount("起床（仮眠 1時間16分）") == 1 }
        }
        http.shutdown()
        assertEquals("one read is enough", 1, asked.size)
        assertEquals("sleep@example.com", JSONObject(asked[0]).getJSONArray("ids").getString(0))
    }

    private fun usageAccess(mode: Int) = shadowOf(app.getSystemService(AppOpsManager::class.java))
        .setMode(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), app.packageName, mode)

    private fun androidx.compose.ui.test.junit4.ComposeTestRule.onAllNodesWithTextCount(text: String) =
        onAllNodes(androidx.compose.ui.test.hasText(text)).fetchSemanticsNodes().size
}
