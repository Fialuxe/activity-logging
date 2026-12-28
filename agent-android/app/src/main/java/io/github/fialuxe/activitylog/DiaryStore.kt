// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import java.time.LocalDate

/** Somewhere the owner stays. An empty [name] is not known yet. */
data class Place(
    val id: Long, val name: String, val lat: Double, val lng: Double,
    val home: Boolean = false, val named: Boolean = false,
)

/** [arrived] at a place, or left it. */
data class Move(val atMs: Long, val arrived: Boolean, val place: Place)

enum class Mode(val label: String) { WALK("徒歩"), BICYCLE("自転車"), VEHICLE("乗り物"), STILL("") }

data class ModeChange(val atMs: Long, val mode: Mode)

enum class NoteKind(val label: String, val prefix: String = "") {
    DID("出来事"),
    GOOD("良かった点", "良かった点："),
    FIX("改善点", "改善点："),
    FEEL("感じたこと"),
    ASK("質問"),
}

/** The owner's own words. [id] is when they were written. */
data class Note(val id: Long, val atMs: Long, val kind: NoteKind, val text: String)

/** A line as the document has it, and as the app had it then. */
data class SharedLine(val doc: String, val app: String)

data class Edit(val atMs: Long, val text: String)

/** Places, moves and notes. Unlike app use, nothing else keeps these. */
class DiaryStore(context: Context, name: String? = "diary.db") : SQLiteOpenHelper(context, name, null, 4) {

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """CREATE TABLE places (id INTEGER PRIMARY KEY, name TEXT NOT NULL, lat REAL NOT NULL,
                lng REAL NOT NULL, home INTEGER NOT NULL DEFAULT 0, named INTEGER NOT NULL DEFAULT 0)""")
        db.execSQL(
            """CREATE TABLE moves (at_ms INTEGER PRIMARY KEY, arrived INTEGER NOT NULL,
                place INTEGER NOT NULL REFERENCES places(id), unsent INTEGER NOT NULL DEFAULT 1)""")
        db.execSQL("CREATE TABLE modes (at_ms INTEGER PRIMARY KEY, mode TEXT NOT NULL)")
        // An empty text is a deleted note the server still has to hear about.
        db.execSQL(
            """CREATE TABLE notes (id INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL, kind TEXT NOT NULL,
                text TEXT NOT NULL, unsent INTEGER NOT NULL DEFAULT 1)""")
        addEdits(db)
        addProjects(db)
        addShared(db)
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2) addEdits(db)
        if (oldVersion < 3) addProjects(db)
        addShared(db)
    }

    /** Lines that are also in the owner's document, and the owner's say on which may be. */
    private fun addShared(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE shared (day TEXT, line TEXT, doc TEXT NOT NULL, app TEXT NOT NULL, PRIMARY KEY (day, line))")
        db.execSQL("CREATE TABLE ticks (day TEXT, line TEXT, ticked INTEGER NOT NULL, PRIMARY KEY (day, line))")
    }

    @Synchronized
    fun shared(day: LocalDate): Map<String, SharedLine> =
        query("SELECT line, doc, app FROM shared WHERE day = '$day'") { it.getString(0) to SharedLine(it.getString(1), it.getString(2)) }.toMap()

    @Synchronized
    fun share(day: LocalDate, line: String, shared: SharedLine) = writableDatabase.execSQL(
        "INSERT OR REPLACE INTO shared VALUES (?, ?, ?, ?)", arrayOf<Any>("$day", line, shared.doc, shared.app))

    @Synchronized
    fun unshare(day: LocalDate, doc: String) =
        writableDatabase.execSQL("DELETE FROM shared WHERE day = ? AND doc = ?", arrayOf<Any>("$day", doc))

    @Synchronized
    fun ticks(day: LocalDate): Map<String, Boolean> =
        query("SELECT line, ticked FROM ticks WHERE day = '$day'") { it.getString(0) to (it.getInt(1) == 1) }.toMap()

    @Synchronized
    fun tick(day: LocalDate, line: String, ticked: Boolean) = writableDatabase.execSQL(
        "INSERT OR REPLACE INTO ticks VALUES (?, ?, ?)", arrayOf<Any>("$day", line, if (ticked) 1 else 0))

    /** For notes about to be written anew, whose lines are "key:0", "key:1" … */
    @Synchronized
    fun forget(day: LocalDate, notes: List<String>) = notes.forEach {
        for (table in listOf("shared", "ticks")) {
            writableDatabase.execSQL("DELETE FROM $table WHERE day = ? AND line LIKE ?", arrayOf<Any>("$day", "$it:%"))
        }
    }

    /** For a new document. */
    @Synchronized
    fun forgetShared() = writableDatabase.execSQL("DELETE FROM shared")

    /** What the owner calls the folders worked in. */
    private fun addProjects(db: SQLiteDatabase) =
        db.execSQL("CREATE TABLE projects (folder TEXT PRIMARY KEY, name TEXT NOT NULL)")

    @Synchronized
    fun nameProject(folder: String, name: String) =
        writableDatabase.execSQL("INSERT OR REPLACE INTO projects VALUES (?, ?)", arrayOf<Any>(folder, name))

    @Synchronized
    fun projects(): Map<String, String> =
        query("SELECT folder, name FROM projects") { it.getString(0) to it.getString(1) }.toMap()

    /** What the owner made of the phone's own lines. An empty text is a line taken out. */
    private fun addEdits(db: SQLiteDatabase) =
        db.execSQL("CREATE TABLE edits (line TEXT PRIMARY KEY, at_ms INTEGER NOT NULL, text TEXT NOT NULL)")

    @Synchronized
    fun rewrite(line: String, edit: Edit) =
        writableDatabase.execSQL("INSERT OR REPLACE INTO edits VALUES (?, ?, ?)", arrayOf<Any>(line, edit.atMs, edit.text))

    @Synchronized
    fun edits(startMs: Long, endMs: Long): Map<String, Edit> =
        query("SELECT line, at_ms, text FROM edits WHERE at_ms >= $startMs AND at_ms < $endMs") {
            it.getString(0) to Edit(it.getLong(1), it.getString(2))
        }.toMap()

    @Synchronized
    fun places(): List<Place> = query("SELECT id, name, lat, lng, home, named FROM places") { it.place(0) }

    fun place(id: Long): Place? = places().firstOrNull { it.id == id }

    @Synchronized
    fun addPlace(name: String, lat: Double, lng: Double, home: Boolean = false): Place {
        val id = writableDatabase.insertOrThrow("places", null, ContentValues().apply {
            put("name", name); put("lat", lat); put("lng", lng); put("home", home)
        })
        if (home) setHome(id)
        return Place(id, name, lat, lng, home)
    }

    @Synchronized
    fun setHome(id: Long) = writableDatabase.execSQL("UPDATE places SET home = (id = ?)", arrayOf<Any>(id))

    /** Also resends the moves there, so that past events carry the new name. */
    @Synchronized
    fun rename(id: Long, name: String, byOwner: Boolean) {
        writableDatabase.execSQL(
            "UPDATE places SET name = ?, named = ? WHERE id = ?", arrayOf<Any>(name, if (byOwner) 1 else 0, id))
        writableDatabase.execSQL("UPDATE moves SET unsent = 1 WHERE place = ?", arrayOf<Any>(id))
    }

    @Synchronized
    fun addMove(atMs: Long, arrived: Boolean, placeId: Long) {
        // Two moves never share a moment: the time is also the key.
        val last = lastMove()?.atMs ?: 0
        writableDatabase.insertOrThrow("moves", null, ContentValues().apply {
            put("at_ms", maxOf(atMs, last + 1)); put("arrived", arrived); put("place", placeId)
        })
    }

    @Synchronized
    fun removeMove(atMs: Long) = writableDatabase.execSQL("DELETE FROM moves WHERE at_ms = ?", arrayOf<Any>(atMs))

    @Synchronized
    fun lastMove(): Move? = moves("1 ORDER BY m.at_ms DESC LIMIT 1").firstOrNull()

    /** Moves of a day, led by the one that says where it began. */
    @Synchronized
    fun movesAround(startMs: Long, endMs: Long): List<Move> =
        moves("m.at_ms < $startMs ORDER BY m.at_ms DESC LIMIT 1") +
            moves("m.at_ms >= $startMs AND m.at_ms < $endMs ORDER BY m.at_ms")

    @Synchronized
    fun unsentMoves(): List<Move> = moves("m.unsent = 1 ORDER BY m.at_ms")

    @Synchronized
    fun markMovesSent(moves: List<Move>) = moves.forEach {
        writableDatabase.execSQL("UPDATE moves SET unsent = 0 WHERE at_ms = ?", arrayOf<Any>(it.atMs))
    }

    @Synchronized
    fun addMode(change: ModeChange) = writableDatabase.execSQL(
        "INSERT OR REPLACE INTO modes VALUES (?, ?)", arrayOf<Any>(change.atMs, change.mode.name))

    @Synchronized
    fun modes(fromMs: Long, toMs: Long): List<ModeChange> =
        query("SELECT at_ms, mode FROM modes WHERE at_ms >= $fromMs AND at_ms < $toMs ORDER BY at_ms") {
            ModeChange(it.getLong(0), Mode.valueOf(it.getString(1)))
        }

    /** How the journey ending in [move] was made; empty for a departure. */
    fun transportTo(move: Move): String {
        if (!move.arrived) return ""
        val from = moves("m.at_ms < ${move.atMs} ORDER BY m.at_ms DESC LIMIT 1").firstOrNull()?.takeIf { !it.arrived }
        return if (from == null) "" else transport(modes(from.atMs, move.atMs), from.atMs, move.atMs)
    }

    @Synchronized
    fun save(note: Note) = writableDatabase.execSQL(
        "INSERT OR REPLACE INTO notes VALUES (?, ?, ?, ?, 1)",
        arrayOf<Any>(note.id, note.atMs, note.kind.name, note.text))

    @Synchronized
    fun notes(startMs: Long, endMs: Long): List<Note> =
        notes("text != '' AND at_ms >= $startMs AND at_ms < $endMs ORDER BY at_ms, id")

    @Synchronized
    fun unsentNotes(): List<Note> = notes("unsent = 1 ORDER BY id")

    @Synchronized
    fun markNotesSent(notes: List<Note>) = notes.forEach {
        // The text guards a note corrected while it was being sent.
        writableDatabase.execSQL(
            "UPDATE notes SET unsent = 0 WHERE id = ? AND text = ? AND kind = ?",
            arrayOf<Any>(it.id, it.text, it.kind.name))
    }

    private fun moves(where: String): List<Move> = query(
        """SELECT m.at_ms, m.arrived, p.id, p.name, p.lat, p.lng, p.home, p.named
            FROM moves m JOIN places p ON p.id = m.place WHERE $where""") {
        Move(it.getLong(0), it.getInt(1) == 1, it.place(2))
    }

    private fun notes(where: String): List<Note> = query("SELECT id, at_ms, kind, text FROM notes WHERE $where") {
        Note(it.getLong(0), it.getLong(1), NoteKind.valueOf(it.getString(2)), it.getString(3))
    }

    private fun Cursor.place(at: Int) = Place(
        getLong(at), getString(at + 1), getDouble(at + 2), getDouble(at + 3), getInt(at + 4) == 1, getInt(at + 5) == 1)

    private fun <T> query(sql: String, read: (Cursor) -> T): List<T> = readableDatabase.rawQuery(sql, null).use {
        buildList { while (it.moveToNext()) add(read(it)) }
    }

    companion object {
        @Volatile private var instance: DiaryStore? = null
        fun get(context: Context) = instance ?: synchronized(this) {
            instance ?: DiaryStore(context.applicationContext).also { instance = it }
        }
    }
}
