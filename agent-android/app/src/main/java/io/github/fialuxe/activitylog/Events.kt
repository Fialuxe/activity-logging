// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.app.AppOpsManager
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.os.Process

/** What the phone reported, by the names the Worker knows. */
enum class EventType(val wireName: String, val hasApp: Boolean = false) {
    RESUMED("activity_resumed", hasApp = true),
    PAUSED("activity_paused", hasApp = true),
    INTERACTION("user_interaction", hasApp = true),
    NOTIFICATION_SEEN("notification_seen", hasApp = true),
    SCREEN_ON("screen_interactive"),
    SCREEN_OFF("screen_non_interactive"),
    LOCKED("keyguard_shown"),
    UNLOCKED("keyguard_hidden"),
    SHUTDOWN("device_shutdown"),
    STARTUP("device_startup"),
}

/** One moment. [packageName] is null for events of the whole device. */
data class PhoneEvent(val atMs: Long, val type: EventType, val packageName: String? = null)

data class AppInfo(val label: String, val genre: String?)

/** Reads the history Android already keeps; nothing runs in between. */
class UsageReader(private val context: Context) {
    private val stats = context.getSystemService(UsageStatsManager::class.java)
    private val apps = HashMap<String, AppInfo>()

    fun hasAccess(): Boolean {
        val mode = context.getSystemService(AppOpsManager::class.java).unsafeCheckOpNoThrow(
            AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName)
        return mode == AppOpsManager.MODE_ALLOWED
    }

    /** Events in [fromMs, toMs), oldest first. */
    fun read(fromMs: Long, toMs: Long): List<PhoneEvent> {
        // Null while the phone has not been unlocked since boot.
        val source = stats.queryEvents(fromMs, toMs) ?: return emptyList()
        val out = ArrayList<PhoneEvent>()
        val event = UsageEvents.Event()
        while (source.getNextEvent(event)) {
            val type = typeOf(event.eventType) ?: continue
            out += PhoneEvent(event.timeStamp, type, event.packageName.takeIf { type.hasApp })
        }
        return out.sortedBy { it.atMs }
    }

    fun appInfo(packageName: String): AppInfo = apps.getOrPut(packageName) {
        val manager = context.packageManager
        try {
            val info = manager.getApplicationInfo(packageName, 0)
            AppInfo(manager.getApplicationLabel(info).toString(), genreOf(info))
        } catch (_: PackageManager.NameNotFoundException) {
            AppInfo(packageName, null)
        }
    }

    private fun typeOf(value: Int): EventType? = when (value) {
        UsageEvents.Event.ACTIVITY_RESUMED -> EventType.RESUMED
        UsageEvents.Event.ACTIVITY_PAUSED -> EventType.PAUSED
        UsageEvents.Event.USER_INTERACTION -> EventType.INTERACTION
        NOTIFICATION_SEEN -> EventType.NOTIFICATION_SEEN
        UsageEvents.Event.SCREEN_INTERACTIVE -> EventType.SCREEN_ON
        UsageEvents.Event.SCREEN_NON_INTERACTIVE -> EventType.SCREEN_OFF
        UsageEvents.Event.KEYGUARD_SHOWN -> EventType.LOCKED
        UsageEvents.Event.KEYGUARD_HIDDEN -> EventType.UNLOCKED
        UsageEvents.Event.DEVICE_SHUTDOWN -> EventType.SHUTDOWN
        UsageEvents.Event.DEVICE_STARTUP -> EventType.STARTUP
        else -> null
    }

    private fun genreOf(info: ApplicationInfo): String? = when (info.category) {
        ApplicationInfo.CATEGORY_GAME -> "game"
        ApplicationInfo.CATEGORY_AUDIO -> "audio"
        ApplicationInfo.CATEGORY_VIDEO -> "video"
        ApplicationInfo.CATEGORY_IMAGE -> "image"
        ApplicationInfo.CATEGORY_SOCIAL -> "social"
        ApplicationInfo.CATEGORY_NEWS -> "news"
        ApplicationInfo.CATEGORY_MAPS -> "maps"
        ApplicationInfo.CATEGORY_PRODUCTIVITY -> "productivity"
        else -> null
    }

    private companion object {
        /** UsageEvents.Event.NOTIFICATION_SEEN; delivered, but not in the public SDK. */
        const val NOTIFICATION_SEEN = 10
    }
}
