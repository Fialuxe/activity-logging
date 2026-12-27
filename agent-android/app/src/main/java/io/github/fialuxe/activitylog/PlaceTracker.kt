// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.content.SharedPreferences
import kotlin.math.cos
import kotlin.math.hypot

data class Spot(val lat: Double, val lng: Double) {
    /** Metres; flat-earth is exact enough for the few hundred that matter. */
    fun distanceTo(other: Spot): Double {
        val y = (other.lat - lat) * 111_320
        val x = (other.lng - lng) * 111_320 * cos(Math.toRadians(lat))
        return hypot(x, y)
    }
}

/** What Android is asked to report. Only one of the two is ever armed. */
interface Fences {
    /** Wake me when the phone leaves this place. Costs next to nothing. */
    fun watchStay(place: Place)

    /** Wake me when it settles near [around], or reaches a known place. */
    fun watchJourney(around: Spot, known: List<Place>)
}

/**
 * Leaving home, travelling, arriving, coming home. The phone is always
 * either at a place or on a journey, and each answer from Android moves
 * it between the two; the position itself is never followed.
 */
class PlaceTracker(
    private val store: DiaryStore,
    private val prefs: SharedPreferences,
    private val fences: Fences,
    private val nameOf: (Spot) -> String?,
) {
    /** On a journey: where the phone last came to rest, and since when. */
    private val resting: Pair<Spot, Long>?
        get() = if (!prefs.contains("since")) null else
            Spot(prefs.getString("lat", null)!!.toDouble(), prefs.getString("lng", null)!!.toDouble()) to
                prefs.getLong("since", 0)

    fun current(): Place? = store.lastMove()?.takeIf { it.arrived }?.place

    /** The fence around the current place reports the phone outside it. */
    @Synchronized
    fun left(at: Spot, nowMs: Long) {
        val place = current() ?: return
        store.addMove(nowMs, arrived = false, place.id)
        rest(at, nowMs)
    }

    /** Still travelling: the phone also left the spot it was near. */
    @Synchronized
    fun movedOn(at: Spot, nowMs: Long) {
        if (current() == null) rest(at, nowMs)
    }

    /** The phone has stayed near one spot long enough to call it a place. */
    @Synchronized
    fun settled() {
        val (spot, since) = resting ?: return
        if (current() == null) arrive(placeAt(spot), since)
    }

    /** The phone reached a place the owner already knows. */
    @Synchronized
    fun reached(placeId: Long, atMs: Long) {
        if (current() == null) store.place(placeId)?.let { arrive(it, atMs) }
    }

    /**
     * Compares the state with a position that was at hand anyway. Android
     * drops its fences on reboot and when location is switched off.
     */
    @Synchronized
    fun check(at: Spot, nowMs: Long) {
        val place = current()
        val rest = resting
        when {
            place == null && rest == null -> arrive(placeAt(at), nowMs)
            place != null && at.distanceTo(place.spot) > CHECK_M -> left(at, nowMs)
            place != null -> fences.watchStay(place)
            rest!!.first.distanceTo(at) > RADIUS_M -> rest(at, nowMs)
            nowMs - rest.second >= SETTLE_MS -> settled()
            else -> fences.watchJourney(rest.first, known())
        }
        store.places().filter { it.name.isEmpty() }.take(3).forEach { unnamed ->
            nameOf(unnamed.spot)?.let { store.rename(unnamed.id, it, byOwner = false) }
        }
    }

    /** The owner says: this is home. */
    @Synchronized
    fun setHome(at: Spot, nowMs: Long) {
        val here = nearest(at)
        val home = here ?: store.addPlace("家", at.lat, at.lng)
        store.setHome(home.id)
        store.rename(home.id, "家", byOwner = true)
        if (current()?.id == home.id) return
        if (current() != null) store.addMove(nowMs, arrived = false, current()!!.id)
        arrive(store.place(home.id)!!, nowMs)
    }

    private fun arrive(place: Place, atMs: Long) {
        prefs.edit().clear().apply()
        val departure = store.lastMove()
        // Out and back within minutes is the position wavering, not a trip.
        if (departure != null && !departure.arrived && departure.place.id == place.id &&
            atMs - departure.atMs < WAVER_MS
        ) store.removeMove(departure.atMs) else store.addMove(atMs, arrived = true, place.id)
        fences.watchStay(place)
    }

    private fun rest(at: Spot, nowMs: Long) {
        prefs.edit().putString("lat", at.lat.toString()).putString("lng", at.lng.toString())
            .putLong("since", nowMs).apply()
        fences.watchJourney(at, known())
    }

    private fun placeAt(spot: Spot): Place =
        nearest(spot) ?: store.addPlace(nameOf(spot).orEmpty(), spot.lat, spot.lng)

    private fun nearest(spot: Spot): Place? = store.places().minByOrNull { it.spot.distanceTo(spot) }
        ?.takeIf { it.spot.distanceTo(spot) <= RADIUS_M }

    /** Home first, then named ones: Android allows 100 fences in total. */
    private fun known() = store.places().sortedWith(compareBy({ !it.home }, { !it.named }, { -it.id })).take(60)

    companion object {
        /** Indoor positions wander by a hundred metres. */
        const val RADIUS_M = 180.0
        private const val CHECK_M = 400.0

        /** Longer than a traffic jam or a change of trains usually takes. */
        const val SETTLE_MS = 8 * 60_000L
        const val WAVER_MS = 10 * 60_000L
    }
}

val Place.spot get() = Spot(lat, lng)

/** "乗り物30分・徒歩12分": how a journey was made, longest first. */
fun transport(changes: List<ModeChange>, fromMs: Long, toMs: Long): String {
    // Listened to on journeys only: the last one before belongs to another.
    val modes = changes.filter { it.atMs in fromMs until toMs }
    val spent = LinkedHashMap<Mode, Long>()
    modes.forEachIndexed { index, change ->
        val end = modes.getOrNull(index + 1)?.atMs ?: toMs
        spent.merge(change.mode, end - change.atMs, Long::plus)
    }
    return spent.filter { (mode, ms) -> mode != Mode.STILL && ms >= 60_000 }.entries
        .sortedByDescending { it.value }.joinToString("・") { (mode, ms) -> "${mode.label}${ms / 60_000}分" }
}
