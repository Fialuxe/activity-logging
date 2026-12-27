// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import org.junit.Assert.assertEquals
import org.junit.Test

class DayTest {
    private val min = 60_000L
    private val start = 1_000 * 86_400_000L
    private val end = start + 24 * 60 * min
    private fun at(minute: Int, type: EventType, name: String? = null) = PhoneEvent(start + minute * min, type, name)
    private fun day(vararg events: PhoneEvent, now: Long = end) =
        dayOf(events.toList(), start, end, now) { if (it == "home") null else it }
    private fun Day.shape() = sessions.map { Triple(it.app, (it.startMs - start) / min, (it.endMs - start) / min) }

    @Test fun switchingAppsEndsTheFirst() = assertEquals(
        listOf(Triple("a", 0L, 5L), Triple("b", 5L, 9L)),
        day(at(0, EventType.RESUMED, "a"), at(5, EventType.RESUMED, "b"), at(5, EventType.PAUSED, "a"),
            at(9, EventType.PAUSED, "b")).shape())

    @Test fun appOpenAtMidnightCountsFromMidnight() = assertEquals(
        listOf(Triple("a", 0L, 30L)),
        day(at(-40, EventType.RESUMED, "a"), at(30, EventType.SCREEN_OFF)).shape())

    @Test fun screenOffEndsUse() = assertEquals(
        listOf(Triple("a", 1L, 4L)),
        day(at(1, EventType.RESUMED, "a"), at(4, EventType.SCREEN_OFF), at(50, EventType.SCREEN_ON)).shape())

    @Test fun launcherOverAnUnpausedAppDoesNotEndIt() = assertEquals(
        listOf(Triple("a", 0L, 20L)),
        day(at(0, EventType.RESUMED, "a"), at(3, EventType.RESUMED, "home"), at(4, EventType.PAUSED, "home"),
            at(20, EventType.PAUSED, "a")).shape())

    @Test fun appUnderneathComesBack() = assertEquals(
        listOf(Triple("a", 0L, 5L), Triple("b", 5L, 7L), Triple("a", 7L, 10L)),
        day(at(0, EventType.RESUMED, "a"), at(5, EventType.RESUMED, "b"), at(7, EventType.PAUSED, "b"),
            at(10, EventType.PAUSED, "a")).shape())

    @Test fun stillOpenCountsUpToNow() = assertEquals(
        listOf(Triple("a", 10L, 15L)), day(at(10, EventType.RESUMED, "a"), now = start + 15 * min).shape())

    @Test fun batteryDeathEndsUseAtTheLastSignOfLife() = assertEquals(
        listOf(Triple("a", 0L, 3L)),
        day(at(0, EventType.RESUMED, "a"), at(3, EventType.INTERACTION, "a"), at(600, EventType.STARTUP)).shape())

    @Test fun totalsAndUnlocks() {
        val day = day(at(-5, EventType.UNLOCKED), at(0, EventType.UNLOCKED), at(0, EventType.RESUMED, "Edge"),
            at(10, EventType.RESUMED, "LINE"), at(12, EventType.LOCKED), at(20, EventType.UNLOCKED),
            at(20, EventType.RESUMED, "Edge"), at(25, EventType.SCREEN_OFF))
        assertEquals(17 * min, day.totalMs)
        assertEquals(2, day.unlocks)
        assertEquals(listOf(AppTotal("Edge", 15 * min), AppTotal("LINE", 2 * min)), day.apps)
        assertEquals(mapOf(Cluster.BROWSING to 15 * min, Cluster.PERSONAL to 2 * min), day.clusters)
    }
}
