// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import java.io.IOException
import java.time.LocalDate
import java.time.ZoneId
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

enum class SyncResult { DONE, RETRY, NEEDS_USER }

/** Sends everything since the last success. Safe to repeat: the server drops repeats. */
class Syncer(
    private val settings: Settings,
    private val readEvents: (Long, Long) -> List<PhoneEvent>,
    private val hasAccess: () -> Boolean,
    private val appInfo: (String) -> AppInfo,
    private val plays: PlayStore,
    private val diary: DiaryStore,
    private val server: Server = Server(settings.endpoint, settings.device, settings.token),
) {
    fun run(nowMs: Long): SyncResult = synchronized(LOCK) {
        if (!settings.isConfigured) return SyncResult.NEEDS_USER
        // Without access the history reads as empty. Moving on would lose it.
        if (!hasAccess()) return SyncResult.NEEDS_USER
        try {
            sendEvents(nowMs)
            val pending = plays.unsent()
            pending.chunked(BATCH).forEach { batch ->
                server.ingest(batch.map { it.toRecord(settings.device, appInfo(it.packageName)) })
                plays.markSent(batch, nowMs)
            }
            sendDiary(nowMs)
            server.heartbeat()
            settings.lastSuccessMs = nowMs
            settings.lastError = ""
            SyncResult.DONE
        } catch (e: ServerException) {
            val rejected = e.status == 401 || e.status == 403
            settings.lastError = if (rejected) "トークンか端末名がサーバーと一致しません" else
                "サーバーが応答を返しませんでした（${e.status}）"
            if (rejected) SyncResult.NEEDS_USER else SyncResult.RETRY
        } catch (_: IOException) {
            settings.lastError = "サーバーにつながりませんでした"
            SyncResult.RETRY
        }
    }

    private fun sendEvents(nowMs: Long) {
        val sent = settings.sentThroughMs
        val fromMs = when {
            sent == 0L -> startOfToday()
            sent > nowMs -> nowMs - CLOCK_BACK_MS // The clock was set back.
            else -> sent
        }
        for (batch in readEvents(fromMs, nowMs).chunked(BATCH)) {
            server.ingest(batch.map { event ->
                event.toRecord(settings.device, event.packageName?.let(appInfo))
            })
            settings.sentThroughMs = batch.last().atMs
        }
        settings.sentThroughMs = nowMs
    }

    private fun sendDiary(nowMs: Long) {
        // A departure may yet turn out to be the position wavering.
        val moves = diary.unsentMoves().filter { it.arrived || nowMs - it.atMs > PlaceTracker.WAVER_MS }
        moves.chunked(BATCH).forEach { batch ->
            server.ingest(batch.map { it.toRecord(settings.device, diary.transportTo(it)) })
            diary.markMovesSent(batch)
        }
        diary.unsentNotes().chunked(BATCH).forEach { batch ->
            server.ingest(batch.map { it.toRecord(settings.device) })
            diary.markNotesSent(batch)
        }
    }

    private fun startOfToday() = LocalDate.now().atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli()

    companion object {
        private val LOCK = Any()
        private const val BATCH = 500
        private const val CLOCK_BACK_MS = 3_600_000L

        fun runNow(context: Context): SyncResult {
            val now = System.currentTimeMillis()
            PlaybackListener.refresh(now)
            PlaceWatch.get(context).refresh()
            TraceReader(context).countSteps()
            val reader = UsageReader(context)
            return Syncer(Settings(context), reader::read, reader::hasAccess, reader::appInfo,
                PlayStore.get(context), DiaryStore.get(context)).run(now)
        }
    }
}

/**
 * The only thing that runs on its own. Android picks the moment inside
 * each window, usually while the phone is awake for something else.
 */
class SyncJobService : JobService() {
    override fun onStartJob(params: JobParameters): Boolean {
        thread(name = "sync") {
            val result = Syncer.runNow(this)
            jobFinished(params, result == SyncResult.RETRY)
        }
        return true
    }

    override fun onStopJob(params: JobParameters) = true

    companion object {
        private const val JOB_ID = 1

        /** Every three hours: Android keeps the history, so rarer only means later. */
        private val PERIOD_MS = TimeUnit.HOURS.toMillis(3)

        fun schedule(context: Context) {
            val scheduler = context.getSystemService(JobScheduler::class.java)
            // Scheduling again would restart the period each time the app opens.
            if (scheduler.getPendingJob(JOB_ID) != null) return
            scheduler.schedule(
                JobInfo.Builder(JOB_ID, ComponentName(context, SyncJobService::class.java))
                    .setPeriodic(PERIOD_MS)
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setRequiresBatteryNotLow(true)
                    .setPersisted(true)
                    .build())
        }
    }
}
