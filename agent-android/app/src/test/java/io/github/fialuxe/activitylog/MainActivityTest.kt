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
import java.net.HttpURLConnection
import java.net.URL
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.concurrent.CopyOnWriteArrayList
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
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

    /** Picked in the browser, read, sent, and advice shown: against stand-ins for the server and Google. */
    @Test fun theDocumentGoesBothWays() {
        usageAccess(AppOpsManager.MODE_ALLOWED)
        val today = LocalDate.now()
        val doc = FakeDoc("### 20250101", "0800 起床")
        doc.comment("0800 起床", "早起きですね")
        doc.anchors = JSONObject() // They would have to move with the text; the quote finds the line as well.
        val writes = CopyOnWriteArrayList<JSONObject>()
        val tokens = CopyOnWriteArrayList<String>()
        var port = 0
        var file = ""
        val http = MockWebServer()
        http.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path!!
                val body = request.body.readUtf8()
                return MockResponse().setBody(when {
                    path == "/doc/connect" -> """{"url":"https://accounts.example.com/","state":"asked"}""".also { port = JSONObject(body).getInt("port") }
                    path == "/doc/grant" -> """{"grant":"${JSONObject(body).getString("code")}"}""".also { file = JSONObject(body).getString("file") }
                    path == "/doc/token" -> """{"file":"${JSONObject(body).getString("grant")}","token":"google","expires_in":3599}"""
                    path.startsWith("/v1/documents/sealed") -> {
                        tokens += request.getHeader("Authorization")
                        if (path.endsWith(":batchUpdate")) JSONObject(body).also(writes::add).getJSONArray("requests").let { all ->
                            doc.apply(List(all.length()) { all.getJSONObject(it) })
                            "{}"
                        } else doc.json().toString()
                    }
                    else -> "{}"
                })
            }
        }
        http.start()
        GoogleDocs.api = "http://127.0.0.1:${http.port}"
        Settings(app).apply {
            endpoint = GoogleDocs.api
            token = "secret"
            lastSuccessMs = System.currentTimeMillis()
        }
        DiaryStore.get(app).save(Note(1, System.currentTimeMillis(), NoteKind.DID, "図鑑を読んだ"))
        fun back(query: String) = (URL("http://127.0.0.1:$port/doc?$query").openConnection() as HttpURLConnection).responseCode
        ActivityScenario.launch(MainActivity::class.java).use {
            compose.waitUntil(10_000) { compose.onAllNodesWithTextCount("【質問など】") == 1 }
            compose.onNodeWithText("Docs").performClick()
            compose.onNodeWithText("ドキュメントを選ぶ").performClick()
            compose.waitUntil(10_000) { compose.waitForIdle(); shadowOf(app).nextStartedActivity?.dataString == "https://accounts.example.com/" }
            // An answer to a question nobody asked connects nothing, and the door stays open.
            assertEquals(404, back("state=other&code=evil&picked_file_ids=x"))
            assertEquals(200, back("state=asked&code=sealed&picked_file_ids=picked"))
            compose.waitUntil(10_000) { compose.onAllNodesWithTextCount("ドキュメントに出す（1行）") == 1 }
            assertEquals(0, writes.size)
            compose.onNodeWithText("ドキュメントに出す（1行）").performClick()
            compose.waitUntil(10_000) { compose.onAllNodesWithTextCount("ドキュメントに出すものはありません") == 1 }
            assertEquals("### ${today.format(DateTimeFormatter.BASIC_ISO_DATE)}", doc.show().first())
            assertTrue(doc.show()[1].endsWith(" 図鑑を読んだ"))
            assertEquals("r", writes.single().getJSONObject("writeControl").getString("requiredRevisionId"))
            compose.onNodeWithText("1/1").performClick()
            compose.waitUntil(10_000) { compose.onAllNodesWithTextCount("早起きですね") == 1 }
            compose.onNodeWithText("アプリに取り込む").performClick()
            compose.waitUntil(10_000) { compose.onAllNodesWithTextCount("アプリに取り込む") == 0 }
            assertEquals(1, writes.size)
        }
        http.shutdown()
        assertEquals("picked", file)
        assertEquals("sealed", Settings(app).docGrant)
        assertEquals(setOf("Bearer google"), tokens.toSet())
    }

    private fun usageAccess(mode: Int) = shadowOf(app.getSystemService(AppOpsManager::class.java))
        .setMode(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), app.packageName, mode)

    private fun androidx.compose.ui.test.junit4.ComposeTestRule.onAllNodesWithTextCount(text: String) =
        onAllNodes(androidx.compose.ui.test.hasText(text)).fetchSemanticsNodes().size
}
