// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.Settings as SystemSettings
import android.app.NotificationManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.lifecycleScope
import io.github.fialuxe.activitylog.ui.ActivityLogTheme
import io.github.fialuxe.activitylog.ui.DayScreen
import io.github.fialuxe.activitylog.ui.DayState
import io.github.fialuxe.activitylog.ui.Notice
import io.github.fialuxe.activitylog.ui.SettingsScreen
import io.github.fialuxe.activitylog.ui.SettingsState
import java.io.IOException
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class MainActivity : ComponentActivity() {
    private val settings by lazy { Settings(this) }
    private val usage by lazy { UsageReader(applicationContext) }
    private val hidden by lazy { coveringPackages() }

    private var date by mutableStateOf(LocalDate.now())
    private var day by mutableStateOf<Day?>(null)
    private var nowMs by mutableStateOf(System.currentTimeMillis())
    private var sending by mutableStateOf(false)
    private var status by mutableStateOf<ServerStatus?>(null)
    private var inSettings by mutableStateOf(false)
    private var checking by mutableStateOf(false)
    private var saved by mutableStateOf<Pair<String, Boolean>?>(null)
    private var loading: Job? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        inSettings = !settings.isConfigured || !usage.hasAccess()
        if (settings.isConfigured) SyncJobService.schedule(this)
        setContent {
            ActivityLogTheme {
                BackHandler(enabled = inSettings) { leaveSettings() }
                if (inSettings) {
                    SettingsScreen(
                        settingsState(), onUsage = { open(SystemSettings.ACTION_USAGE_ACCESS_SETTINGS) },
                        onTitles = { open(SystemSettings.ACTION_NOTIFICATION_LISTENER_SETTINGS) },
                        onAppInfo = { open(SystemSettings.ACTION_APPLICATION_DETAILS_SETTINGS, ownPackage()) },
                        onSave = ::save, onBack = ::leaveSettings)
                } else {
                    DayScreen(dayState(), onDate = { date = it; load() }, onSend = ::send, onSettings = { inSettings = true })
                }
            }
        }
    }

    override fun onResume() {
        super.onResume()
        // Left open overnight: "today" has moved on.
        if (day?.let { nowMs in it.startMs until it.endMs } != false) date = LocalDate.now()
        load()
        // The radio and the screen are on already, so this costs little.
        if (settings.isConfigured && nowMs - settings.lastSuccessMs > OPEN_SEND_MS) send()
    }

    private fun load() {
        nowMs = System.currentTimeMillis()
        val target = date
        loading?.cancel()
        loading = lifecycleScope.launch {
            val loaded = withContext(Dispatchers.Default) {
                if (!usage.hasAccess()) return@withContext null
                val zone = ZoneId.systemDefault()
                val start = target.atStartOfDay(zone).toInstant().toEpochMilli()
                val end = target.plusDays(1).atStartOfDay(zone).toInstant().toEpochMilli()
                dayOf(usage.read(start - LOOKBACK_MS, minOf(end, nowMs)), start, end, nowMs) { name ->
                    if (name in hidden) null else usage.appInfo(name).label
                }
            }
            day = loaded
        }
    }

    private fun send() {
        if (sending) return
        sending = true
        lifecycleScope.launch {
            withContext(Dispatchers.IO) {
                if (Syncer.runNow(applicationContext) == SyncResult.DONE) status = fetchStatus()
            }
            nowMs = System.currentTimeMillis()
            sending = false
        }
    }

    private fun fetchStatus(): ServerStatus? = try {
        Server(settings.endpoint, settings.device, settings.token).status()
    } catch (_: IOException) {
        null
    }

    private fun save(endpointInput: String, deviceInput: String, tokenInput: String) {
        val endpoint = Settings.cleanEndpoint(endpointInput)
        if (endpoint == null) {
            saved = "URLは https:// で始まるものを入れてください" to false
            return
        }
        val device = deviceInput.trim()
        val token = tokenInput.trim().ifEmpty { settings.token }
        checking = true
        lifecycleScope.launch {
            // Tried before it is stored, so a typo cannot replace what works.
            val problem = withContext(Dispatchers.IO) {
                try {
                    status = Server(endpoint, device, token).status()
                    null
                } catch (e: ServerException) {
                    if (e.status == 401) "トークンか端末名がサーバーと一致しません" else
                        "このURLは活動ログのサーバーではないようです（${e.status}）"
                } catch (_: Exception) {
                    "サーバーにつながりませんでした。URLと通信を確かめてください"
                }
            }
            checking = false
            if (problem != null) {
                saved = problem to false
                return@launch
            }
            if (endpoint != settings.endpoint || device != settings.device) settings.sentThroughMs = 0
            settings.endpoint = endpoint
            settings.device = device
            settings.token = token
            saved = "つながりました" to true
            SyncJobService.schedule(applicationContext)
            send()
        }
    }

    private fun leaveSettings() {
        inSettings = false
        saved = null
        load()
    }

    private fun dayState() = DayState(
        date = date, today = LocalDate.now(), nowMs = nowMs, day = day,
        lastSentMs = settings.lastSuccessMs, sending = sending, notice = notice())

    private fun notice(): Notice? {
        val silent = status?.silentDevices.orEmpty() - settings.device
        return when {
            sending -> null
            !usage.hasAccess() -> Notice("使ったアプリを読む許可がありません", "設定") { inSettings = true }
            !settings.isConfigured -> Notice("送り先が決まっていません", "設定") { inSettings = true }
            settings.lastError.isNotEmpty() -> Notice(settings.lastError, "設定") { inSettings = true }
            silent.isNotEmpty() -> Notice("${silent.joinToString("、")} から26時間以上届いていません", null)
            else -> null
        }
    }

    private fun settingsState() = SettingsState(
        // Read on every resume: nowMs changes there.
        usageAllowed = nowMs > 0 && usage.hasAccess(),
        titlesAllowed = getSystemService(NotificationManager::class.java)
            .isNotificationListenerAccessGranted(ComponentName(this, PlaybackListener::class.java)),
        endpoint = settings.endpoint, device = settings.device, hasToken = settings.token.isNotEmpty(),
        checking = checking, result = saved)

    /** Launchers and system surfaces: they cover an app without being one. */
    private fun coveringPackages(): Set<String> {
        val home = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
        return packageManager.queryIntentActivities(home, 0).mapTo(HashSet()) { it.activityInfo.packageName }
            .minus("com.android.settings") + SYSTEM_SURFACES
    }

    private fun ownPackage() = Uri.fromParts("package", packageName, null)

    private fun open(action: String, data: Uri? = null) {
        try {
            startActivity(Intent(action, data))
        } catch (_: ActivityNotFoundException) {
            startActivity(Intent(SystemSettings.ACTION_SETTINGS))
        }
    }

    private companion object {
        const val LOOKBACK_MS = 12 * 3_600_000L
        const val OPEN_SEND_MS = 15 * 60_000L

        /** Mirrors DEFAULT_SYSTEM_PACKAGES in worker/blocks.js, minus what phones never show. */
        val SYSTEM_SURFACES = setOf(
            "android", "com.android.systemui", "com.google.android.permissioncontroller",
            "com.android.permissioncontroller", "com.google.android.packageinstaller",
            "com.android.packageinstaller", "com.android.intentresolver", "com.google.android.gms",
            "com.google.android.documentsui", "com.android.documentsui", "com.google.android.captiveportallogin")
    }
}
