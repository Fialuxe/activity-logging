// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.content.Context
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class SyncTest {
    private val context: Context = RuntimeEnvironment.getApplication()
    private val settings = Settings(context)
    private val plays = PlayStore(context, null)
    private val diary = DiaryStore(context, null)
    private val requests = ArrayList<Pair<String, JSONObject>>()
    private var answer: (Int) -> Int = { 200 }
    private var reply: (JSONObject) -> String = { "{}" }
    private val http = MockWebServer().apply {
        dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                assertEquals("Bearer secret", request.getHeader("Authorization"))
                val body = JSONObject(request.body.readUtf8())
                requests += request.path!! to body
                return MockResponse().setResponseCode(answer(requests.size)).setBody(reply(body))
            }
        }
        start()
    }
    private val now = System.currentTimeMillis()
    private var events = emptyList<PhoneEvent>()
    private var access = true

    @Before fun configure() {
        settings.endpoint = "http://127.0.0.1:${http.port}"
        settings.token = "secret"
        settings.sentThroughMs = now - 100_000
    }

    @After fun stop() = http.shutdown()

    private fun sync() = Syncer(
        settings, { from, to -> events.filter { it.atMs in from until to } }, { access }, { AppInfo("Edge", "social") },
        plays, diary).run(now)

    private fun records(index: Int) = requests[index].second.getJSONArray("records")

    @Test fun sendsEventsInTheWorkersShape() {
        events = listOf(PhoneEvent(now - 5_000, EventType.RESUMED, "com.microsoft.emmx"),
            PhoneEvent(now - 1_000, EventType.SCREEN_OFF))
        assertEquals(SyncResult.DONE, sync())
        assertEquals(listOf("/ingest", "/heartbeat"), requests.map { it.first })
        assertEquals("android", requests[0].second.getString("device"))
        val opened = records(0).getJSONObject(0)
        assertEquals("Edge", opened.getString("app"))
        assertEquals("event", opened.getString("kind"))
        assertEquals("activity_resumed", opened.getJSONObject("meta").getString("event_type"))
        assertEquals("com.microsoft.emmx", opened.getJSONObject("meta").getString("package"))
        assertFalse(records(0).getJSONObject(1).has("app"))
        assertEquals(now, settings.sentThroughMs)
    }

    @Test fun nothingNewCostsOneRequest() {
        assertEquals(SyncResult.DONE, sync())
        assertEquals(listOf("/heartbeat"), requests.map { it.first })
    }

    @Test fun failureHalfWayResumesFromTheLastBatchSent() {
        events = List(1_200) { PhoneEvent(now - 90_000 + it, EventType.INTERACTION, "a") }
        answer = { if (it == 2) 503 else 200 }
        assertEquals(SyncResult.RETRY, sync())
        assertEquals(now - 90_000 + 499, settings.sentThroughMs)
        assertTrue(settings.lastError.isNotEmpty())
        requests.clear()
        answer = { 200 }
        assertEquals(SyncResult.DONE, sync())
        assertEquals(701, records(0).length() + records(1).length())
        assertEquals("", settings.lastError)
    }

    @Test fun withoutAccessNothingIsSkipped() {
        access = false
        val before = settings.sentThroughMs
        assertEquals(SyncResult.NEEDS_USER, sync())
        assertEquals(before, settings.sentThroughMs)
        assertTrue(requests.isEmpty())
    }

    @Test fun wrongTokenIsNotRetried() {
        answer = { 401 }
        assertEquals(SyncResult.NEEDS_USER, sync())
    }

    @Test fun aPlayIsResentUnderTheSameKeyUntilItEnds() {
        plays.update("p", "Song", true, now - 50_000)
        plays.touchOpen(setOf("p"), now - 20_000)
        sync()
        val first = records(0).getJSONObject(0)
        plays.update("p", "Song", false, now - 10_000)
        requests.clear()
        sync()
        val second = records(0).getJSONObject(0)
        assertEquals(first.getString("idempotency_key"), second.getString("idempotency_key"))
        assertEquals(30_000, first.getLong("end_ms") - first.getLong("start_ms"))
        assertEquals(40_000, second.getLong("end_ms") - second.getLong("start_ms"))
        requests.clear()
        sync()
        assertEquals(listOf("/heartbeat"), requests.map { it.first })
    }

    @Test fun repeatedReportsAreOnePlayAndAShortPauseDoesNotSplitIt() {
        plays.update("p", null, true, now - 90_000)
        plays.update("p", "A", true, now - 80_000)
        plays.update("p", "A", true, now - 70_000)
        plays.update("p", "A", false, now - 60_000)
        plays.update("p", "A", true, now - 40_000)
        plays.update("p", "B", true, now - 20_000)
        plays.update("p", "B", false, now)
        assertEquals(
            listOf("A" to 60_000L, "B" to 20_000L), plays.unsent().map { it.title to it.endMs - it.startMs })
    }

    @Test fun aPlayLeftOpenByACrashEndsWhereItWasLastSeen() {
        plays.update("p", "A", true, now - 90_000)
        plays.touchOpen(setOf("p"), now - 60_000)
        plays.closeAll()
        plays.update("p", "A", true, now + 7_200_000)
        plays.update("p", "A", false, now + 7_210_000)
        assertEquals(listOf(30_000L, 10_000L), plays.unsent().map { it.endMs - it.startMs })
    }

    @Test fun endpointForgivesPastingButNotPlainHttp() {
        assertEquals("https://a.workers.dev", Settings.cleanEndpoint(" a.workers.dev/ "))
        assertEquals("https://a.workers.dev", Settings.cleanEndpoint("https://a.workers.dev"))
        assertNull(Settings.cleanEndpoint("http://a.workers.dev"))
        assertNull(Settings.cleanEndpoint("nonsense"))
    }

    @Test fun movesAndNotesGoOnceAndCorrectionsAgain() {
        val home = diary.addPlace("家", 1.0, 2.0, home = true)
        diary.addMove(now - 5_000_000, true, home.id)
        diary.addMove(now - 60_000, false, home.id) // May still be the position wavering.
        val note = Note(1, now - 1_000, NoteKind.FEEL, "眠い")
        diary.save(note)
        assertEquals(SyncResult.DONE, sync())
        val sent = requests.filter { it.first == "/ingest" }.flatMap { (_, body) ->
            body.getJSONArray("records").let { list -> List(list.length()) { list.getJSONObject(it) } }
        }
        assertEquals(listOf("家", "眠い"), sent.map { it.getString("title") })
        assertEquals("place_arrive", sent[0].getJSONObject("meta").getString("event_type"))
        requests.clear()
        diary.save(note.copy(text = ""))
        sync()
        val again = requests.first { it.first == "/ingest" }.second.getJSONArray("records").getJSONObject(0)
        assertEquals("（削除）", again.getString("title"))
        assertEquals(sent[1].getString("idempotency_key"), again.getString("idempotency_key"))
        assertTrue(diary.notes(0, now).isEmpty())
    }

    @Test fun aCalendarFollowsTheCalendarAppUntilChosen() {
        val shared = DeviceCalendar(1, "共有", "me", "me/shared", shown = false)
        assertEquals(false, settings.uses(shared))
        settings.foundRecords(shared)
        assertTrue(settings.uses(shared))
        settings.use(shared, true)
        assertTrue(settings.uses(shared.copy(id = 9)))
        assertTrue(settings.uses(shared.copy(key = "me/own", shown = true)))
    }

    /** People with many shared calendars have more than the Worker takes at once. */
    @Test fun manyCalendarsAreAskedForInParts() {
        reply = { request ->
            val ids = request.getJSONArray("ids")
            JSONObject().put("calendars", JSONArray(List(ids.length()) {
                JSONObject().put("id", ids.getString(it)).put("events", JSONArray())
            })).toString()
        }
        val ids = List(95) { "$it@example.com" }
        val answer = Server(settings.endpoint, "android", "secret").calendars(ids, 0, 1)
        assertEquals(listOf(40, 40, 15), requests.map { it.second.getJSONArray("ids").length() })
        assertEquals(ids.toSet(), answer.keys)
    }
}
