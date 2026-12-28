// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.content.Context

/** Where to send, and how far sending has got. Kept in app-private storage. */
class Settings(context: Context) {
    private val prefs = context.getSharedPreferences("settings", Context.MODE_PRIVATE)

    var endpoint by text("endpoint")
    var device by text("device", "android")
    var token by text("token")

    /** Events before this moment are on the server. */
    var sentThroughMs by number("sent_through_ms")
    var lastSuccessMs by number("last_success_ms")

    /** Why the last attempt failed, or empty. */
    var lastError by text("last_error")

    /** Setup hints the owner has waved away, by name. */
    var dismissed by text("dismissed")

    /** The owner's own yes or no; until then, what the calendar app shows and what has held records. */
    fun uses(calendar: DeviceCalendar) =
        prefs.getBoolean("calendar:${calendar.key}", calendar.shown || holdsRecords(calendar))
    fun isUndecided(calendar: DeviceCalendar) = !prefs.contains("calendar:${calendar.key}")

    /** Sleep and PC records often sit in a calendar people hide. */
    fun holdsRecords(calendar: DeviceCalendar) = prefs.getBoolean("records:${calendar.key}", false)
    fun foundRecords(calendar: DeviceCalendar) = prefs.edit().putBoolean("records:${calendar.key}", true).apply()
    fun use(calendar: DeviceCalendar, use: Boolean) = prefs.edit().putBoolean("calendar:${calendar.key}", use).apply()

    /** Apps the diary may call by name. */
    var namedApps: Set<String>
        get() = prefs.getStringSet("named_apps", emptySet())!!.toSet()
        set(value) = prefs.edit().putStringSet("named_apps", value).apply()

    /** The way into the owner's document, readable by the server only. Empty until connected. */
    var docGrant by text("doc_grant")
    var docId by text("doc_id")
    /** Set while the browser is out asking for one. */
    var docNonce by text("doc_nonce")

    val isConfigured get() = endpoint.isNotEmpty() && device.isNotEmpty() && token.isNotEmpty()

    private fun text(key: String, default: String = "") = Pref(
        { prefs.getString(key, default)!! }, { prefs.edit().putString(key, it).apply() })

    private fun number(key: String) = Pref(
        { prefs.getLong(key, 0) }, { prefs.edit().putLong(key, it).apply() })

    private class Pref<T>(private val read: () -> T, private val write: (T) -> Unit) {
        operator fun getValue(owner: Any, property: kotlin.reflect.KProperty<*>) = read()
        operator fun setValue(owner: Any, property: kotlin.reflect.KProperty<*>, value: T) = write(value)
    }

    companion object {
        /** Accepts what people paste: spaces, a trailing slash, no scheme. Null if not HTTPS. */
        fun cleanEndpoint(input: String): String? {
            val text = input.trim().trimEnd('/')
            val url = if ("://" in text) text else "https://$text"
            val host = url.removePrefix("https://")
            return url.takeIf { it.startsWith("https://") && host.contains('.') && host.none(Char::isWhitespace) }
        }
    }
}
