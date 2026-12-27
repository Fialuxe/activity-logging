// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.Manifest.permission.ACTIVITY_RECOGNITION
import android.Manifest.permission.READ_CALENDAR
import android.Manifest.permission.READ_CALL_LOG
import android.Manifest.permission.READ_EXTERNAL_STORAGE
import android.Manifest.permission.READ_MEDIA_IMAGES
import android.annotation.SuppressLint
import android.content.ContentResolver
import android.content.ContentUris
import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.CalendarContract
import android.provider.CalendarContract.Attendees
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import android.provider.CalendarContract.Instances
import android.provider.CallLog
import android.provider.MediaStore.Images.Media
import com.google.android.gms.fitness.FitnessLocal
import com.google.android.gms.fitness.data.LocalDataType
import com.google.android.gms.fitness.data.LocalField
import com.google.android.gms.fitness.request.LocalDataReadRequest
import com.google.android.gms.tasks.Tasks
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.concurrent.TimeUnit

/** [key] stays the same when the calendar is synced afresh; [shown] is the tick in the calendar app. */
data class DeviceCalendar(
    val id: Long, val name: String, val account: String, val key: String, val shown: Boolean,
    /** Its name at Google, or empty for a calendar from elsewhere. */
    val googleId: String = "",
    /** Whether any of its events are on this phone. */
    val filled: Boolean = true,
)

/**
 * What other apps already keep about the day. Read when the diary is
 * opened and never copied: anything not allowed is simply left out.
 */
class TraceReader(private val context: Context) {

    /**
     * [chosen] tells whether a calendar belongs in the diary. What Google
     * itself says ([online], by calendar) wins over this phone's copy, which
     * may be empty or late.
     */
    fun calendar(
        startMs: Long, endMs: Long, online: Map<String, List<CalendarEntry>?> = emptyMap(),
        chosen: (DeviceCalendar) -> Boolean,
    ): List<CalendarEntry> {
        val (fetched, copied) = calendars().filter(chosen).partition { online[it.googleId] != null }
        return (fetched.flatMap { online[it.googleId].orEmpty() } + copies(copied, startMs, endMs))
            .filter { !it.allDay || it.covers(startMs) }.distinct().sortedBy { it.startMs }
    }

    private fun copies(calendars: List<DeviceCalendar>, startMs: Long, endMs: Long): List<CalendarEntry> {
        val ids = calendars.joinToString(",") { "${it.id}" }
        if (ids.isEmpty()) return emptyList()
        val uri = Instances.CONTENT_URI.buildUpon().appendPath("$startMs").appendPath("$endMs").build()
        return rows(
            uri, arrayOf(Instances.TITLE, Instances.BEGIN, Instances.END, Instances.ALL_DAY, Instances.DESCRIPTION),
            "${Instances.SELF_ATTENDEE_STATUS} != ${Attendees.ATTENDEE_STATUS_DECLINED} AND ${Instances.CALENDAR_ID} IN ($ids)",
            order = Instances.BEGIN,
        ) {
            val allDay = it.getInt(3) == 1
            CalendarEntry(it.getString(0).orEmpty().ifBlank { "予定" }, it.getLong(1), it.getLong(2), allDay, it.getString(4).orEmpty())
        }
    }

    fun calendars(): List<DeviceCalendar> {
        if (!context.allowed(READ_CALENDAR)) return emptyList()
        val filled = rows(
            Events.CONTENT_URI, arrayOf(Events.CALENDAR_ID), "1", order = Events._ID) { it.getLong(0) }.toSet()
        return rows(
            Calendars.CONTENT_URI,
            arrayOf(
                Calendars._ID, Calendars.CALENDAR_DISPLAY_NAME, Calendars.ACCOUNT_NAME, Calendars.OWNER_ACCOUNT,
                Calendars.VISIBLE, Calendars.ACCOUNT_TYPE),
            "1", order = "${Calendars.ACCOUNT_NAME}, ${Calendars.CALENDAR_DISPLAY_NAME}",
        ) {
            val account = it.getString(2).orEmpty()
            DeviceCalendar(
                it.getLong(0), it.getString(1).orEmpty().ifBlank { "名前のないカレンダー" }, account,
                key = "$account/${it.getString(3).orEmpty().ifEmpty { it.getString(1).orEmpty() }}",
                shown = it.getInt(4) == 1,
                googleId = if (it.getString(5) == "com.google") it.getString(3).orEmpty() else "",
                filled = it.getLong(0) in filled)
        }
    }

    /** Asks Android to fetch what is new, as pulling down in the calendar app does. */
    fun fetchCalendars() {
        if (context.allowed(READ_CALENDAR)) ContentResolver.requestSync(null, CalendarContract.AUTHORITY, Bundle())
    }

    /** All-day events are kept in UTC, so yesterday's reaches into a Japanese morning. */
    private fun CalendarEntry.covers(startMs: Long): Boolean {
        val date = Instant.ofEpochMilli(startMs).atZone(ZoneId.systemDefault()).toLocalDate()
        val noon = date.atTime(12, 0).toInstant(ZoneOffset.UTC).toEpochMilli()
        return noon in this.startMs until endMs
    }

    fun photos(startMs: Long, endMs: Long): List<Photo> {
        if (!context.allowed(PHOTOS)) return emptyList()
        return rows(
            Media.EXTERNAL_CONTENT_URI, arrayOf(Media._ID, Media.DATE_TAKEN),
            // The camera's own folder: screenshots and saved images are not memories.
            "${Media.DATE_TAKEN} >= $startMs AND ${Media.DATE_TAKEN} < $endMs AND ${Media.RELATIVE_PATH} LIKE 'DCIM/%' " +
                "AND ${Media.RELATIVE_PATH} NOT LIKE '%Screenshots%'",
            order = Media.DATE_TAKEN,
        ) { Photo(it.getLong(1), ContentUris.withAppendedId(Media.EXTERNAL_CONTENT_URI, it.getLong(0))) }
    }

    fun calls(startMs: Long, endMs: Long): List<Call> {
        if (!context.allowed(READ_CALL_LOG)) return emptyList()
        return rows(
            CallLog.Calls.CONTENT_URI,
            arrayOf(CallLog.Calls.DATE, CallLog.Calls.CACHED_NAME, CallLog.Calls.NUMBER, CallLog.Calls.DURATION),
            "${CallLog.Calls.DATE} >= $startMs AND ${CallLog.Calls.DATE} < $endMs AND ${CallLog.Calls.DURATION} >= 30",
            order = CallLog.Calls.DATE,
        ) {
            val name = it.getString(1).orEmpty().ifBlank { it.getString(2).orEmpty().ifBlank { "非通知" } }
            Call(it.getLong(0), name, it.getLong(3) * 1000)
        }
    }

    /** Asks Google Play services to keep counting steps. They hold ten days. */
    @SuppressLint("MissingPermission")
    fun countSteps() {
        if (context.allowed(ACTIVITY_RECOGNITION)) {
            FitnessLocal.getLocalRecordingClient(context).subscribe(LocalDataType.TYPE_STEP_COUNT_DELTA)
        }
    }

    /** Blocking. Null when steps are not counted on this phone. */
    @SuppressLint("MissingPermission")
    fun steps(startMs: Long, endMs: Long): Int? {
        if (!context.allowed(ACTIVITY_RECOGNITION) || endMs <= startMs) return null
        val request = LocalDataReadRequest.Builder().aggregate(LocalDataType.TYPE_STEP_COUNT_DELTA)
            .bucketByTime(1, TimeUnit.DAYS).setTimeRange(startMs / 1000, endMs / 1000, TimeUnit.SECONDS).build()
        return try {
            Tasks.await(FitnessLocal.getLocalRecordingClient(context).readData(request), 5, TimeUnit.SECONDS)
                .buckets.flatMap { it.dataSets }.flatMap { it.dataPoints }
                .sumOf { it.getValue(LocalField.FIELD_STEPS).asInt() }
        } catch (_: Exception) {
            null // Play services too old, or no step sensor.
        }
    }

    private fun <T> rows(uri: Uri, columns: Array<String>, where: String, order: String, read: (Cursor) -> T): List<T> = try {
        context.contentResolver.query(uri, columns, where, null, order)?.use {
            buildList { while (it.moveToNext()) add(read(it)) }
        }.orEmpty()
    } catch (_: RuntimeException) {
        emptyList() // A provider this phone lacks or guards.
    }

    companion object {
        val PHOTOS = if (Build.VERSION.SDK_INT >= 33) READ_MEDIA_IMAGES else READ_EXTERNAL_STORAGE
    }
}
