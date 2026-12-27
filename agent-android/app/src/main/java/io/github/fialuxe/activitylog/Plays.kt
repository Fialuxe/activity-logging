// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

/** One title played by one app. [endMs] is the last moment known to be playing. */
data class Play(
    val packageName: String,
    val title: String,
    val startMs: Long,
    val endMs: Long,
    val open: Boolean,
)

/** Titles played in the last days. Android keeps no history of these. */
class PlayStore(context: Context, name: String? = "plays.db") :
    SQLiteOpenHelper(context, name, null, 1) {

    override fun onCreate(db: SQLiteDatabase) = db.execSQL(
        """CREATE TABLE plays (
            package TEXT NOT NULL, start_ms INTEGER NOT NULL, title TEXT NOT NULL,
            end_ms INTEGER NOT NULL, open INTEGER NOT NULL, unsent INTEGER NOT NULL DEFAULT 1,
            PRIMARY KEY (package, start_ms))""")

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

    /**
     * Records what [packageName] is doing now. Players repeat themselves on
     * every seek and buffer; only a real change writes to storage.
     * A null [title] means the player has not named the media yet.
     */
    @Synchronized
    fun update(packageName: String, title: String?, playing: Boolean, nowMs: Long) {
        val last = latest(packageName)
        val current = last?.takeIf { it.open }
        if (current != null) {
            val same = title == null || title == current.title
            if (playing && same) return
            save(current.copy(endMs = maxOf(nowMs, current.startMs), open = false))
        }
        if (!playing || title.isNullOrBlank()) return
        val resumed = last?.takeIf { it.title == title && nowMs - it.endMs in 0..RESUME_MS }
        save(resumed?.copy(endMs = nowMs, open = true) ?: Play(packageName, title, nowMs, nowMs, true))
    }

    /** Extends what is still playing to [nowMs], so a day can be sent before it ends. */
    @Synchronized
    fun touchOpen(packages: Set<String>, nowMs: Long) =
        query("open = 1").filter { it.packageName in packages }.forEach { save(it.copy(endMs = nowMs)) }

    /** Ends every play at the last moment it was seen, claiming nothing after it. */
    @Synchronized
    fun closeAll() = query("open = 1").forEach { save(it.copy(open = false)) }

    @Synchronized
    fun unsent(): List<Play> = query("unsent = 1").filter { it.endMs - it.startMs >= MIN_PLAY_MS }

    @Synchronized
    fun markSent(plays: List<Play>, nowMs: Long) {
        for (play in plays) {
            // end_ms guards a play that moved on while it was being sent.
            writableDatabase.execSQL(
                "UPDATE plays SET unsent = 0 WHERE package = ? AND start_ms = ? AND end_ms = ?",
                arrayOf<Any>(play.packageName, play.startMs, play.endMs))
        }
        writableDatabase.execSQL(
            "DELETE FROM plays WHERE open = 0 AND end_ms < ? AND (unsent = 0 OR end_ms - start_ms < ?)",
            arrayOf<Any>(nowMs - KEEP_MS, MIN_PLAY_MS))
    }

    /** What was playing between two moments, cut to them. */
    @Synchronized
    fun during(startMs: Long, endMs: Long): List<Play> =
        query("end_ms > ? AND start_ms < ? ORDER BY start_ms", "$startMs", "$endMs")
            .map { it.copy(startMs = maxOf(it.startMs, startMs), endMs = minOf(it.endMs, endMs)) }

    private fun latest(packageName: String) =
        query("package = ? ORDER BY start_ms DESC LIMIT 1", packageName).firstOrNull()

    private fun query(where: String, vararg args: String): List<Play> =
        readableDatabase.rawQuery(
            "SELECT package, title, start_ms, end_ms, open FROM plays WHERE $where", args).use {
            buildList {
                while (it.moveToNext()) {
                    add(Play(it.getString(0), it.getString(1), it.getLong(2), it.getLong(3), it.getInt(4) == 1))
                }
            }
        }

    private fun save(play: Play) {
        writableDatabase.insertWithOnConflict("plays", null, ContentValues().apply {
            put("package", play.packageName)
            put("title", play.title)
            put("start_ms", play.startMs)
            put("end_ms", play.endMs)
            put("open", if (play.open) 1 else 0)
            put("unsent", 1)
        }, SQLiteDatabase.CONFLICT_REPLACE)
    }

    companion object {
        private const val RESUME_MS = 60_000L
        private const val MIN_PLAY_MS = 5_000L

        /** As long as Android keeps app use: the diary shows both. */
        private const val KEEP_MS = 8 * 86_400_000L

        @Volatile private var instance: PlayStore? = null
        fun get(context: Context) = instance ?: synchronized(this) {
            instance ?: PlayStore(context.applicationContext).also { instance = it }
        }
    }
}
