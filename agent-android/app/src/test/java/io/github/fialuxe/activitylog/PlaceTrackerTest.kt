// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.content.Context
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class PlaceTrackerTest {
    private val context: Context = RuntimeEnvironment.getApplication()
    private val store = DiaryStore(context, null)
    private val armed = ArrayList<String>()
    private val fences = object : Fences {
        override fun watchStay(place: Place) { armed += "stay ${place.name}" }
        override fun watchJourney(around: Spot, known: List<Place>) { armed += "journey" }
    }
    private var geocoder: String? = "青葉町1丁目"
    private fun tracker() = PlaceTracker(
        store, context.getSharedPreferences("test", Context.MODE_PRIVATE), fences) { geocoder }
    private val tracker = tracker()

    private val home = Spot(10.0000, 20.0000)
    private val nearHome = Spot(10.0020, 20.0000) // 220 m
    private val station = Spot(10.0100, 20.0100)
    private val campus = Spot(10.0500, 20.0400)
    private fun min(minutes: Int) = 1_800_000_000_000L + minutes * 60_000L

    private fun told() = store.movesAround(0, Long.MAX_VALUE)
        .map { "${(it.atMs - min(0)) / 60_000} ${if (it.arrived) "着" else "発"} ${it.place.name}" }

    @Test fun aDayOut() {
        tracker.setHome(home, min(0))
        tracker.left(nearHome, min(100))
        tracker.movedOn(station, min(110))
        tracker.movedOn(campus, min(140))
        tracker.settled() // Eight minutes later; the arrival is when it stopped moving.
        tracker.left(station, min(400))
        tracker.reached(tracker.homeId(), min(440))
        assertEquals(listOf("0 着 家", "100 発 家", "140 着 青葉町1丁目", "400 発 青葉町1丁目", "440 着 家"), told())
        assertEquals("stay 家", armed.last())
    }

    @Test fun waveringPositionIsNoOuting() {
        tracker.setHome(home, min(0))
        tracker.left(nearHome, min(100))
        tracker.reached(tracker.homeId(), min(104))
        assertEquals(listOf("0 着 家"), told())
        // A walk around the block is one.
        tracker.left(nearHome, min(200))
        tracker.reached(tracker.homeId(), min(225))
        assertEquals(listOf("0 着 家", "200 発 家", "225 着 家"), told())
    }

    @Test fun lateOrRepeatedAnswersChangeNothing() {
        tracker.settled()
        tracker.movedOn(station, min(1))
        assertEquals(emptyList<String>(), told())
        tracker.setHome(home, min(5))
        tracker.settled()
        tracker.movedOn(station, min(6))
        tracker.reached(tracker.homeId(), min(7))
        assertEquals(listOf("5 着 家"), told())
    }

    @Test fun survivesBeingKilledOnTheWay() {
        tracker.setHome(home, min(0))
        tracker.left(nearHome, min(100))
        tracker.movedOn(campus, min(140))
        tracker().settled()
        assertEquals("140 着 青葉町1丁目", told().last())
    }

    @Test fun aCheckCatchesUpWhenAndroidForgotTheFences() {
        tracker.setHome(home, min(0))
        tracker.check(Spot(10.0001, 20.0001), min(60))
        assertEquals("stay 家", armed.last())
        tracker.check(campus, min(180))
        assertEquals("180 発 家", told().last())
        tracker.check(campus, min(185))
        assertEquals("180 発 家", told().last())
        tracker.check(campus, min(360))
        assertTrue(told().last().endsWith("着 青葉町1丁目"))
    }

    @Test fun ownersNameStaysAndReachesPastMoves() {
        geocoder = null
        tracker.check(campus, min(0))
        assertEquals("名前のない場所", store.unsentMoves().single().toRecord("android", "").getString("title"))
        store.markMovesSent(store.unsentMoves())
        geocoder = "青葉町1丁目"
        tracker.check(campus, min(200))
        assertEquals("青葉町1丁目", store.unsentMoves().single().place.name)
        store.rename(store.places().single().id, "大学", byOwner = true)
        tracker.check(campus, min(400))
        val record = store.unsentMoves().single().toRecord("android", "")
        assertEquals("大学", record.getString("title"))
        // The position itself never leaves the phone.
        assertTrue("10.0" !in record.toString() && "20.0" !in record.toString())
    }

    @Test fun transportIsWhatTheTimeWentTo() {
        val modes = listOf(
            ModeChange(min(0), Mode.WALK), ModeChange(min(12), Mode.STILL),
            ModeChange(min(15), Mode.VEHICLE), ModeChange(min(45), Mode.WALK))
        assertEquals("乗り物30分・徒歩17分", transport(modes, min(0), min(50)))
        // The walk that ended the last journey is not part of this one.
        assertEquals("", transport(modes, min(60), min(90)))
        assertEquals("", transport(emptyList(), min(0), min(50)))
    }

    private fun PlaceTracker.homeId() = store.places().single { it.home }.id

    @Test fun editsWorkOnADatabaseOfTheFirstVersion() {
        context.openOrCreateDatabase("old.db", 0, null).use { it.version = 1 }
        val updated = DiaryStore(context, "old.db")
        updated.rewrite("event:1", Edit(min(10), "延期"))
        updated.rewrite("event:1", Edit(min(20), ""))
        assertEquals(mapOf("event:1" to Edit(min(20), "")), updated.edits(min(0), min(1440)))
    }
}
