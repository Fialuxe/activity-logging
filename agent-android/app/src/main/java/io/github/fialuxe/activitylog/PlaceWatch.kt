// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.Manifest.permission.ACCESS_BACKGROUND_LOCATION
import android.Manifest.permission.ACCESS_FINE_LOCATION
import android.Manifest.permission.ACTIVITY_RECOGNITION
import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.location.Geocoder
import android.location.Location
import android.os.SystemClock
import com.google.android.gms.location.ActivityRecognition
import com.google.android.gms.location.ActivityTransition
import com.google.android.gms.location.ActivityTransitionRequest
import com.google.android.gms.location.ActivityTransitionResult
import com.google.android.gms.location.CurrentLocationRequest
import com.google.android.gms.location.DetectedActivity
import com.google.android.gms.location.Geofence
import com.google.android.gms.location.GeofencingEvent
import com.google.android.gms.location.GeofencingRequest
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.google.android.gms.tasks.Tasks
import java.io.IOException
import java.util.Locale
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

fun Context.allowed(permission: String) = checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

/** Google Play services do the watching, shared with every other app. */
@SuppressLint("MissingPermission") // Every entry point checks canWatch().
class PlaceWatch private constructor(private val context: Context) : Fences {
    private val geofencing = LocationServices.getGeofencingClient(context)
    private val recognition = ActivityRecognition.getClient(context)
    val tracker = PlaceTracker(
        DiaryStore.get(context), context.getSharedPreferences("journey", Context.MODE_PRIVATE), this, ::nameOf)

    fun canWatch() = context.allowed(ACCESS_FINE_LOCATION) && context.allowed(ACCESS_BACKGROUND_LOCATION)

    /** Blocking. Puts the fences back and catches up with a missed move. */
    fun refresh() {
        if (canWatch()) here()?.let { tracker.check(it, System.currentTimeMillis()) }
    }

    /** Blocking. False when the position could not be read. */
    fun setHomeHere(): Boolean {
        if (!canWatch()) return false
        tracker.setHome(here() ?: return false, System.currentTimeMillis())
        return true
    }

    override fun watchStay(place: Place) {
        if (context.allowed(ACTIVITY_RECOGNITION)) recognition.removeActivityTransitionUpdates(modes())
        arm(listOf(
            fence(STAY, place.spot).setTransitionTypes(Geofence.GEOFENCE_TRANSITION_EXIT)
                // Hearing of it minutes later is what makes a stay cheap.
                .setNotificationResponsiveness(RELAXED_MS).build()),
            // Fires at once if the phone has already gone.
            GeofencingRequest.INITIAL_TRIGGER_EXIT)
    }

    override fun watchJourney(around: Spot, known: List<Place>) {
        if (context.allowed(ACTIVITY_RECOGNITION)) {
            val changes = MODES.keys.map {
                ActivityTransition.Builder().setActivityType(it)
                    .setActivityTransition(ActivityTransition.ACTIVITY_TRANSITION_ENTER).build()
            }
            recognition.requestActivityTransitionUpdates(ActivityTransitionRequest(changes), modes())
        }
        val settle = fence(REST, around)
            .setTransitionTypes(Geofence.GEOFENCE_TRANSITION_EXIT or Geofence.GEOFENCE_TRANSITION_DWELL)
            .setLoiteringDelay(PlaceTracker.SETTLE_MS.toInt()).build()
        // Home counts from the doorstep; elsewhere passing by must not count.
        val places = known.map {
            val fence = fence(KNOWN + it.id, it.spot)
            if (it.home) fence.setTransitionTypes(Geofence.GEOFENCE_TRANSITION_ENTER).build() else
                fence.setTransitionTypes(Geofence.GEOFENCE_TRANSITION_DWELL).setLoiteringDelay(PASS_MS.toInt()).build()
        }
        // No INITIAL_TRIGGER_ENTER: the journey starts at the edge of the
        // place just left, and that must not read as coming back.
        arm(places + settle, GeofencingRequest.INITIAL_TRIGGER_DWELL)
    }

    private fun arm(fences: List<Geofence>, initial: Int) {
        val request = GeofencingRequest.Builder().addGeofences(fences).setInitialTrigger(initial).build()
        geofencing.removeGeofences(crossings()).addOnCompleteListener {
            geofencing.addGeofences(request, crossings())
        }
    }

    private fun fence(id: String, spot: Spot) = Geofence.Builder().setRequestId(id)
        .setCircularRegion(spot.lat, spot.lng, PlaceTracker.RADIUS_M.toFloat())
        .setExpirationDuration(Geofence.NEVER_EXPIRE)

    private fun here(): Spot? = try {
        Tasks.await(
            LocationServices.getFusedLocationProviderClient(context).getCurrentLocation(
                CurrentLocationRequest.Builder().setPriority(Priority.PRIORITY_BALANCED_POWER_ACCURACY)
                    .setMaxUpdateAgeMillis(FRESH_MS).setDurationMillis(20_000).build(), null),
            25, TimeUnit.SECONDS)?.takeIf { it.accuracy <= COARSE_M }?.spot
    } catch (_: Exception) {
        null // No position now; the next refresh tries again.
    }

    /** "青葉町1丁目". Asks Google's geocoder, once per new place. */
    @Suppress("DEPRECATION") // The callback version only exists from Android 13.
    private fun nameOf(spot: Spot): String? = try {
        Geocoder(context, Locale.JAPAN).getFromLocation(spot.lat, spot.lng, 1)?.firstOrNull()?.run {
            listOfNotNull(locality ?: adminArea, subLocality ?: thoroughfare).joinToString("").ifEmpty { null }
        }
    } catch (_: IOException) {
        null
    }

    // Mutable, because Android fills in what happened.
    private fun crossings() = pending(PlaceReceiver.CROSSING)
    private fun modes() = pending(PlaceReceiver.MODE)
    private fun pending(action: String) = PendingIntent.getBroadcast(
        context, 0, Intent(context, PlaceReceiver::class.java).setAction(action),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE)

    companion object {
        const val STAY = "stay"
        const val REST = "rest"
        const val KNOWN = "place:"
        const val PASS_MS = 5 * 60_000L
        private const val RELAXED_MS = 2 * 60_000
        private const val FRESH_MS = 5 * 60_000L

        /** A fix vaguer than this cannot tell one place from the next. */
        private const val COARSE_M = 250f

        val MODES = mapOf(
            DetectedActivity.WALKING to Mode.WALK, DetectedActivity.RUNNING to Mode.WALK,
            DetectedActivity.ON_BICYCLE to Mode.BICYCLE, DetectedActivity.IN_VEHICLE to Mode.VEHICLE,
            DetectedActivity.STILL to Mode.STILL)

        @SuppressLint("StaticFieldLeak") // Holds the application context only.
        @Volatile private var instance: PlaceWatch? = null
        fun get(context: Context) = instance ?: synchronized(this) {
            instance ?: PlaceWatch(context.applicationContext).also { instance = it }
        }
    }
}

private val Location.spot get() = Spot(latitude, longitude)

/** Fence crossings, changes of transport, and the restart that forgets both. */
class PlaceReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val watch = PlaceWatch.get(context)
        val pending = goAsync()
        thread(name = "place") {
            try {
                when (intent.action) {
                    CROSSING -> GeofencingEvent.fromIntent(intent)?.let { crossed(watch, it) }
                    MODE -> ActivityTransitionResult.extractResult(intent)?.transitionEvents?.forEach { event ->
                        val ago = SystemClock.elapsedRealtime() - event.elapsedRealTimeNanos / 1_000_000
                        PlaceWatch.MODES[event.activityType]?.let {
                            DiaryStore.get(context).addMode(ModeChange(System.currentTimeMillis() - ago, it))
                        }
                    }
                    Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED -> watch.refresh()
                }
            } finally {
                pending.finish()
            }
        }
    }

    private fun crossed(watch: PlaceWatch, event: GeofencingEvent) {
        if (event.hasError() || !watch.canWatch()) return
        val at = event.triggeringLocation ?: return
        val now = System.currentTimeMillis()
        val ids = event.triggeringGeofences.orEmpty().map { it.requestId }
        val known = ids.firstOrNull { it.startsWith(PlaceWatch.KNOWN) }?.removePrefix(PlaceWatch.KNOWN)?.toLong()
        when (event.geofenceTransition) {
            Geofence.GEOFENCE_TRANSITION_EXIT -> when {
                PlaceWatch.STAY in ids -> watch.tracker.left(at.spot, now)
                PlaceWatch.REST in ids -> watch.tracker.movedOn(at.spot, now)
            }
            Geofence.GEOFENCE_TRANSITION_ENTER -> known?.let { watch.tracker.reached(it, now) }
            Geofence.GEOFENCE_TRANSITION_DWELL ->
                if (known != null) watch.tracker.reached(known, now - PlaceWatch.PASS_MS) else watch.tracker.settled()
        }
    }

    companion object {
        const val CROSSING = "io.github.fialuxe.activitylog.CROSSING"
        const val MODE = "io.github.fialuxe.activitylog.MODE"
    }
}
