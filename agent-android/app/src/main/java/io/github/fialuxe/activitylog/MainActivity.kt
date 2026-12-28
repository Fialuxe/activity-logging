// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.content.ActivityNotFoundException
import android.Manifest.permission
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Intent
import android.database.ContentObserver
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.CalendarContract
import android.util.Size
import android.widget.Toast
import android.provider.Settings as SystemSettings
import android.app.NotificationManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.lifecycleScope
import io.github.fialuxe.activitylog.ui.ActivityLogTheme
import io.github.fialuxe.activitylog.ui.CalendarChoice
import io.github.fialuxe.activitylog.ui.DAYS_KEPT
import io.github.fialuxe.activitylog.ui.DayScreen
import io.github.fialuxe.activitylog.ui.DayState
import io.github.fialuxe.activitylog.ui.DiaryActions
import io.github.fialuxe.activitylog.ui.DiaryScreen
import io.github.fialuxe.activitylog.ui.DiaryState
import io.github.fialuxe.activitylog.ui.Extra
import io.github.fialuxe.activitylog.ui.Frame
import io.github.fialuxe.activitylog.ui.Notice
import io.github.fialuxe.activitylog.ui.SettingsScreen
import io.github.fialuxe.activitylog.ui.SettingsState
import io.github.fialuxe.activitylog.ui.Setup
import io.github.fialuxe.activitylog.ui.Tab
import java.io.IOException
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONException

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

    private val store by lazy { DiaryStore.get(this) }
    private val traces by lazy { TraceReader(applicationContext) }
    private var tab by mutableStateOf(Tab.DIARY)
    private var diary by mutableStateOf<Diary?>(null)
    private var calendars by mutableStateOf(emptyList<CalendarChoice>())
    private var home by mutableStateOf<Place?>(null)
    private var copied by mutableStateOf(false)
    private var writing by mutableStateOf(false)
    private val ask = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { answers ->
        load()
        when {
            // Android asks for "always" separately, and only after "while in use".
            answers[permission.ACCESS_FINE_LOCATION] == true -> askAlways.launch(permission.ACCESS_BACKGROUND_LOCATION)
            // Refused before, Android no longer shows its question: only the app's own page can change it.
            answers.isNotEmpty() && answers.none { it.value || shouldShowRequestPermissionRationale(it.key) } -> openAppInfo()
        }
    }
    private val askAlways = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) lifecycleScope.launch {
            withContext(Dispatchers.IO) { PlaceWatch.get(applicationContext).refresh() }
            load()
        } else if (!shouldShowRequestPermissionRationale(permission.ACCESS_BACKGROUND_LOCATION)) {
            openAppInfo()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        inSettings = !settings.isConfigured || !usage.hasAccess()
        if (savedInstanceState == null) onNote(intent)
        if (settings.isConfigured) SyncJobService.schedule(this)
        setContent {
            ActivityLogTheme {
                BackHandler(enabled = inSettings) { leaveSettings() }
                if (inSettings) {
                    SettingsScreen(
                        settingsState(), onUsage = { open(SystemSettings.ACTION_USAGE_ACCESS_SETTINGS) },
                        onTitles = { open(SystemSettings.ACTION_NOTIFICATION_LISTENER_SETTINGS) },
                        onAppInfo = ::openAppInfo,
                        onCalendar = ::useCalendar,
                        onHome = ::setHome, onSave = ::save, onBack = ::leaveSettings)
                } else {
                    Frame(tab, onTab = ::show, onSettings = { inSettings = true }) {
                        when (tab) {
                            Tab.DIARY -> DiaryScreen(
                                DiaryState(date, LocalDate.now(), diary, notice(others = false), setup(), copied), actions, writeNow = writing) { writing = false }
                            Tab.PHONE -> DayScreen(dayState(), onDate = ::go, onSend = ::send)
                        }
                    }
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

    private val calendarChanges = object : ContentObserver(Handler(Looper.getMainLooper())) {
        override fun onChange(selfChange: Boolean) {
            // A sync reports many changes at once.
            refreshing?.cancel()
            refreshing = lifecycleScope.launch { delay(1_000); load() }
        }
    }
    private var refreshing: Job? = null

    override fun onStart() {
        super.onStart()
        if (!allowed(permission.READ_CALENDAR)) return
        contentResolver.registerContentObserver(CalendarContract.CONTENT_URI, true, calendarChanges)
        traces.fetchCalendars()
    }

    override fun onStop() {
        super.onStop()
        contentResolver.unregisterContentObserver(calendarChanges)
        refreshing?.cancel()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        onNote(intent)
    }

    private fun onNote(intent: Intent) {
        if (intent.action != ACTION_NOTE) return
        inSettings = false
        tab = Tab.DIARY
        date = LocalDate.now()
        writing = true
    }

    private fun show(next: Tab) {
        tab = next
        val oldest = LocalDate.now().minusDays(DAYS_KEPT)
        if (next == Tab.PHONE && date < oldest) go(oldest)
    }

    private fun go(to: LocalDate) {
        date = to
        diary = null
        load()
    }

    private val actions = DiaryActions(
        onDate = ::go,
        onWrite = { line, atMs, text ->
            val renamed = renamed(line, text)
            when {
                line.note != null -> store.save(line.note.copy(atMs = atMs, kind = NoteKind.DID, text = text))
                renamed != null && atMs == line.atMs && line.project != null -> store.nameProject(line.project, renamed)
                renamed != null && atMs == line.atMs && line.place?.home == false ->
                    store.rename(line.place.id, renamed, byOwner = true)
                else -> store.rewrite(line.key, Edit(atMs, text))
            }
            load()
        },
        onWords = { kind, text ->
            val old = diary?.let { if (kind == NoteKind.FEEL) it.feelings else it.questions }.orEmpty()
            val now = System.currentTimeMillis()
            val first = old.firstOrNull() ?: Note(now, timeOfNew(startOf(date), startOf(date.plusDays(1)), now), kind, "")
            store.save(first.copy(text = text))
            old.drop(1).forEach { store.save(it.copy(text = "")) }
            load()
        },
        onCopy = {
            withDiary {
                getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("日報", it.text()))
                copied = true
            }
        },
        onShare = {
            withDiary {
                startActivity(Intent.createChooser(
                    Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, it.text()), null))
            }
        },
        thumbnail = { uri ->
            withContext(Dispatchers.IO) {
                try {
                    contentResolver.loadThumbnail(uri, Size(216, 216), null)
                } catch (_: IOException) {
                    null // Deleted since, or still being written.
                }
            }
        })

    private fun startOf(day: LocalDate) = day.atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli()

    /** Blocking. Puts the day together from what is on the phone. */
    private fun writeDiary(
        target: LocalDate, day: Day?, night: List<Session>, online: Map<String, List<CalendarEntry>?>,
    ): Diary {
        val start = startOf(target)
        val end = startOf(target.plusDays(1))
        return diaryOf(target, start, end, Traces(
            calendar = traces.calendar(start, end, online, settings::uses), moves = store.movesAround(start, end),
            modes = store.modes(start - LOOKBACK_MS, end), notes = store.notes(start, end),
            photos = traces.photos(start, end), calls = traces.calls(start, end),
            plays = PlayStore.get(this).during(start, end), steps = traces.steps(start, minOf(end, nowMs)),
            phone = day, night = night, edits = store.edits(start, end), projects = store.projects()))
    }

    private fun useCalendar(calendar: DeviceCalendar, use: Boolean) {
        settings.use(calendar, use)
        calendars = calendars.map { if (it.calendar.key == calendar.key) it.copy(used = use) else it }
        load()
    }

    /** With what was just written already in it. */
    private fun withDiary(use: (Diary) -> Unit) {
        lifecycleScope.launch {
            loading?.join()
            diary?.let(use)
        }
    }

    private fun setHome() {
        if (!PlaceWatch.get(this).canWatch()) return askForLocation()
        lifecycleScope.launch {
            val done = withContext(Dispatchers.IO) { PlaceWatch.get(applicationContext).setHomeHere() }
            Toast.makeText(
                this@MainActivity, if (done) "ここを家にしました" else "いまの場所が分かりませんでした。少し待ってもう一度押してください",
                Toast.LENGTH_LONG).show()
            load()
        }
    }

    private fun askForLocation() =
        ask.launch(arrayOf(permission.ACCESS_FINE_LOCATION, permission.ACCESS_COARSE_LOCATION))

    private fun extras(): List<Extra> {
        fun one(name: String, why: String, permission: String) =
            Extra(name, why, allowed(permission)) { if (allowed(permission)) openAppInfo() else ask.launch(arrayOf(permission)) }
        return listOf(
            Extra(
                "外出・移動・帰宅", "「常に許可」を選んでください。サーバーへ送るのは場所の名前だけで、座標は送りません。",
                PlaceWatch.get(this).canWatch(),
            ) { if (PlaceWatch.get(this).canWatch()) openAppInfo() else askForLocation() },
            one("予定・睡眠・PC", "Googleカレンダーから、選んだものを読みます。", permission.READ_CALENDAR),
            one("歩数と移動手段", "Androidが数えた値を読みます。", permission.ACTIVITY_RECOGNITION),
            one("写真", "その日に撮った写真を並べます。送りません。", TraceReader.PHOTOS),
            one("通話", "30秒以上の通話の相手と長さです。送りません。", permission.READ_CALL_LOG))
    }

    /** Without these the diary stays almost empty, and nothing else would say why. */
    private fun setup(): Setup? {
        if (nowMs == 0L) return null
        fun dismiss(hint: String) = { settings.dismissed += " $hint"; load() }
        val missing = if ("permissions" in settings.dismissed) emptyList() else extras().filterNot { it.allowed }
        if (missing.isNotEmpty()) return Setup(
            "日報を埋めるには、許可が要ります", "まだ読めないもの：${missing.joinToString("、") { it.name }}",
            "許可する", ::askForMissing, dismiss("permissions"))
        if (home == null && PlaceWatch.get(this).canWatch() && "home" !in settings.dismissed) return Setup(
            "家の場所を教えてください", "家にいるときに押すと、外出と帰宅の記録が始まります。", "ここを家にする", ::setHome, dismiss("home"))
        return null
    }

    private fun askForMissing() {
        val missing = listOf(
            permission.READ_CALENDAR, permission.ACTIVITY_RECOGNITION, TraceReader.PHOTOS, permission.READ_CALL_LOG,
            permission.ACCESS_FINE_LOCATION, permission.ACCESS_COARSE_LOCATION).filterNot(::allowed)
        if (missing.isNotEmpty()) ask.launch(missing.toTypedArray()) else askForLocation()
    }

    private fun openAppInfo() = open(SystemSettings.ACTION_APPLICATION_DETAILS_SETTINGS, ownPackage())

    private fun load() {
        nowMs = System.currentTimeMillis()
        copied = false
        val target = date
        val online = fetched[target]?.calendars.orEmpty()
        loading?.cancel()
        loading = lifecycleScope.launch {
            var night = emptyList<Session>()
            day = withContext(Dispatchers.Default) {
                if (!usage.hasAccess()) return@withContext null
                val start = startOf(target)
                val end = startOf(target.plusDays(1))
                val events = usage.read(start - LOOKBACK_MS, minOf(end, nowMs))
                night = dayOf(events, start - LOOKBACK_MS, end, nowMs, ::labelOf).sessions
                dayOf(events, start, end, nowMs, ::labelOf)
            }
            diary = withContext(Dispatchers.IO) {
                calendars = traces.calendars().map {
                    CalendarChoice(
                        it, settings.uses(it), settings.holdsRecords(it),
                        readable = it.filled || it.googleId !in online || online[it.googleId] != null)
                }
                home = store.places().firstOrNull { it.home }
                writeDiary(target, day, night, online)
            }
            fetchCalendars(target)
        }
    }

    /** What Google answered for one day, and which calendars it was asked for. */
    private class Fetched(val atMs: Long, val asked: Set<String>, val calendars: Map<String, List<CalendarEntry>?>)

    private val fetched = HashMap<LocalDate, Fetched>()
    private var fetching: Pair<LocalDate, Job>? = null
    private var calendarProblem by mutableStateOf<String?>(null)

    /** Reads the day from Google Calendar through the server, then writes the diary again. */
    private fun fetchCalendars(target: LocalDate) {
        if (!settings.isConfigured || !allowed(permission.READ_CALENDAR)) return
        // One still undecided may turn out to hold sleep or PC records.
        val wanted = calendars.map { it.calendar }
            .filter { it.googleId.isNotEmpty() && (settings.uses(it) || settings.isUndecided(it)) }
        val ids = wanted.map { it.googleId }.toSet()
        val last = fetched[target]
        val fresh = last != null && System.currentTimeMillis() - last.atMs < FETCH_MS && last.asked.containsAll(ids)
        if (ids.isEmpty() || fresh || fetching?.let { it.first == target && it.second.isActive } == true) return
        fetching?.second?.cancel()
        fetching = target to lifecycleScope.launch {
            val answer = withContext(Dispatchers.IO) {
                try {
                    calendarProblem = null
                    Server(settings.endpoint, settings.device, settings.token)
                        .calendars(ids, startOf(target), startOf(target.plusDays(1)))
                } catch (e: ServerException) {
                    calendarProblem = "Googleカレンダーを読めませんでした（${e.status}）"
                    null
                } catch (_: IOException) {
                    calendarProblem = "Googleカレンダーを読めませんでした。通信を確かめてください"
                    null
                } catch (_: JSONException) {
                    calendarProblem = "Googleカレンダーの返事を読めませんでした"
                    null
                }
            }
            for (calendar in wanted) {
                if (answer?.get(calendar.googleId).orEmpty().any { it.isRecord }) settings.foundRecords(calendar)
            }
            // After a failure, what was read before still stands.
            fetched[target] = Fetched(System.currentTimeMillis(), ids, answer ?: last?.calendars.orEmpty())
            if (target == date) load()
        }
    }

    private fun labelOf(name: String) = if (name in hidden) null else usage.appInfo(name).label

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
        lastSentMs = settings.lastSuccessMs, sending = sending, notice = notice(others = true))

    /** [others]: whether to speak of devices other than this phone. */
    private fun notice(others: Boolean): Notice? {
        val silent = if (!others) emptyList() else status?.silentDevices.orEmpty() - settings.device
        return when {
            sending -> null
            !usage.hasAccess() -> Notice("使ったアプリを読む許可がありません", "設定") { inSettings = true }
            !settings.isConfigured -> Notice("送り先が決まっていません", "設定") { inSettings = true }
            settings.lastError.isNotEmpty() -> Notice(settings.lastError, "設定") { inSettings = true }
            !others && calendarProblem != null -> Notice(calendarProblem!!, null)
            silent.isNotEmpty() -> Notice("${silent.joinToString("、")} から26時間以上届いていません", null)
            else -> null
        }
    }

    private fun settingsState() = SettingsState(
        // Read on every resume: nowMs changes there.
        usageAllowed = nowMs > 0 && usage.hasAccess(),
        titlesAllowed = getSystemService(NotificationManager::class.java)
            .isNotificationListenerAccessGranted(ComponentName(this, PlaybackListener::class.java)),
        calendars = calendars,
        extras = if (nowMs > 0) extras() else emptyList(),
        home = home?.let { "設定済み。引っ越したら、新しい家で押してください。" },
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

    companion object {
        const val ACTION_NOTE = "io.github.fialuxe.activitylog.NOTE"
        private const val LOOKBACK_MS = 12 * 3_600_000L
        private const val OPEN_SEND_MS = 15 * 60_000L
        private const val FETCH_MS = 60_000L

        /** Mirrors DEFAULT_SYSTEM_PACKAGES in worker/blocks.js, minus what phones never show. */
        private val SYSTEM_SURFACES = setOf(
            "android", "com.android.systemui", "com.google.android.permissioncontroller",
            "com.android.permissioncontroller", "com.google.android.packageinstaller",
            "com.android.packageinstaller", "com.android.intentresolver", "com.google.android.gms",
            "com.google.android.documentsui", "com.android.documentsui", "com.google.android.captiveportallogin")
    }
}
