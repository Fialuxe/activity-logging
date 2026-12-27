// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.Manifest.permission.READ_CALENDAR
import android.content.ContentProvider
import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase
import android.net.Uri
import android.provider.CalendarContract
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class TraceReaderTest {
    private val app = RuntimeEnvironment.getApplication()
    private val now = System.currentTimeMillis()
    private val db = SQLiteDatabase.create(null)

    @Before fun aPhoneWithCalendars() {
        shadowOf(app).grantPermissions(READ_CALENDAR)
        db.execSQL("""CREATE TABLE calendars (_id INTEGER, calendar_displayName TEXT, account_name TEXT,
            ownerAccount TEXT, account_type TEXT, visible INTEGER, sync_events INTEGER)""")
        db.execSQL("""CREATE TABLE events (_id INTEGER, calendar_id INTEGER, title TEXT, dtstart INTEGER, begin INTEGER,
            end INTEGER, allDay INTEGER, description TEXT, selfAttendeeStatus INTEGER DEFAULT 0)""")
        Store.db = db
        Robolectric.setupContentProvider(Store::class.java, CalendarContract.AUTHORITY)
        calendar(1, "予定", visible = 1, sync = 1)
        event(1, "読書会", "")
        // Hidden and marked as not synced, though its events are here.
        calendar(2, "Sleep", visible = 0, sync = 0)
        event(2, "Nap", "Asleep: 1h 16m")
        calendar(3, "共有", visible = 0, sync = 1)
        event(3, "誰かの予定", "")
        calendar(4, "空", visible = 1, sync = 0)
    }

    private fun calendar(id: Int, name: String, visible: Int, sync: Int) =
        db.execSQL("INSERT INTO calendars VALUES ($id, '$name', 'me', '$name@g', 'com.google', $visible, $sync)")

    private fun event(calendar: Int, title: String, description: String) = db.execSQL(
        "INSERT INTO events VALUES ($calendar, $calendar, '$title', $now, $now, ${now + 60_000}, 0, '$description', 0)")

    @Test fun sleepIsReadWhateverItsCalendarIsMarkedAs() {
        val reader = TraceReader(app)
        val calendars = reader.calendars().associateBy { it.name }
        assertEquals("Sleep@g", calendars.getValue("Sleep").googleId)
        assertEquals(listOf("空"), calendars.values.filterNot { it.filled }.map { it.name })
        assertEquals(
            setOf("読書会", "Nap"),
            reader.calendar(now - 1, now + 1) { it.name != "共有" }.map { it.title }.toSet())
        // Google's answer replaces the copy; a refused calendar keeps it.
        val online = mapOf("予定@g" to listOf(CalendarEntry("延期", now, now + 1)), "Sleep@g" to null)
        assertEquals(
            setOf("延期", "Nap"),
            reader.calendar(now - 1, now + 1, online) { it.name != "共有" }.map { it.title }.toSet())
    }

    class Store : ContentProvider() {
        override fun onCreate() = true
        override fun query(uri: Uri, columns: Array<String>?, where: String?, args: Array<String>?, order: String?) =
            db.query(if (uri.pathSegments[0] == "calendars") "calendars" else "events", columns, where, args, null, null, order)
        override fun getType(uri: Uri) = null
        override fun insert(uri: Uri, values: ContentValues?) = null
        override fun delete(uri: Uri, where: String?, args: Array<String>?) = 0
        override fun update(uri: Uri, values: ContentValues?, where: String?, args: Array<String>?) = 0
        companion object { lateinit var db: SQLiteDatabase }
    }
}
