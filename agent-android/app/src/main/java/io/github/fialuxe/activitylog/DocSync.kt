// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import io.github.fialuxe.activitylog.Doc.Part
import io.github.fialuxe.activitylog.Doc.State
import java.time.LocalDate

/** One day of the app beside the same day of the document. */
class DocPage(
    val doc: Doc, val diary: Diary, val plan: Doc.Plan, val rows: List<Doc.Row>,
    /** Lines the owner keeps out of the document. */
    val held: List<Doc.Entry>,
    internal val entries: List<Doc.Entry>,
) {
    val changes = rows.filter { it.state == State.ADDED || it.state == State.CHANGED || it.state == State.REMOVED }
    val theirs = rows.filter { it.state == State.THEIRS && it.text.isNotEmpty() }
}

/** Takes days both ways and remembers how the two belong together. */
class DocSync(private val store: DiaryStore) {

    fun page(doc: Doc, diary: Diary, today: LocalDate): DocPage {
        val all = diary.entries()
        val ticks = store.ticks(diary.date)
        val shared = store.shared(diary.date)
        val (wanted, held) = all.partition { ticks[it.key] ?: !it.isPrivate() }
        // As it stands in the document, unless the app's wording has changed since.
        val entries = wanted.map { entry -> shared[entry.key]?.takeIf { it.app == entry.text }?.let { entry.copy(text = it.doc) } ?: entry }
        // The phone forgets app use and steps after some days. That is no reason to take them out.
        val known = all.mapTo(HashSet()) { it.key }
        val (before, forgotten) = shared.entries.partition { (key, _) ->
            key in known || key.startsWith("note:") || diary.date >= today.minusDays(1)
        }
        val plan = doc.plan(diary.date, entries, before.associate { (key, pair) -> key to pair.doc })
        val ours = forgotten.mapTo(HashSet()) { it.value.doc }
        val rows = plan.rows.map { if (it.state == State.THEIRS && it.text in ours) it.copy(state = State.SAME) else it }
        return DocPage(doc, diary, plan, rows, held, wanted)
    }

    /** The document now reads as [page] said it would. */
    fun sent(page: DocPage) {
        val app = page.entries.associate { it.key to it.text }
        for (row in page.changes.filter { it.state == State.REMOVED }) store.unshare(page.diary.date, row.text)
        for ((key, text) in page.plan.written) {
            if (key !in page.plan.kept) store.share(page.diary.date, key, SharedLine(text, app.getValue(key)))
        }
    }

    /** Puts what only the document has into the app. Its lines stay as they are there. */
    fun takeIn(page: DocPage) {
        val diary = page.diary
        val edited = page.plan.written.filterKeys { it in page.plan.kept }.toMutableMap()
        var id = System.currentTimeMillis()
        for (row in page.theirs.filter { it.part == Part.DAY }) {
            val (at, words) = lineOf(row.text, diary.startMs)
            val key = editedInto(row.text, edited)?.also { edited -= it }
            val line = diary.lines.firstOrNull { it.key == key }
            val now = when {
                line == null -> Note(id++, at ?: (diary.endMs - 1), NoteKind.DID, words).also(store::save).let {
                    Line(it.atMs, words, it.key, timed = at != null)
                }
                line.note != null -> line.copy(atMs = at ?: line.atMs, text = words).also {
                    store.save(line.note.copy(atMs = it.atMs, kind = NoteKind.DID, text = words))
                }
                else -> line.copy(atMs = at ?: line.atMs, text = words).also { store.rewrite(line.key, Edit(it.atMs, words)) }
            }
            val text = Diary(diary.date, emptyList(), listOf(now), emptyList(), emptyList(), emptyList()).entries().single().text
            store.share(diary.date, now.key, SharedLine(row.text, text))
        }
        for ((part, kind, notes) in listOf(
            Triple(Part.FEEL, NoteKind.FEEL, diary.feelings), Triple(Part.ASK, NoteKind.ASK, diary.questions))) {
            if (page.theirs.none { it.part == part }) continue
            // Written anew in the document's order; what was held back or not yet sent comes along.
            val replaced = edited.keys.filter { key -> page.theirs.any { it.part == part && editedInto(it.text, mapOf(key to edited.getValue(key))) != null } }
            val rows = page.rows.filter { it.part == part && it.text.isNotEmpty() && it.state != State.REMOVED }
            val held = page.held.filter { it.part == part }
            val note = notes.firstOrNull() ?: Note(id++, diary.endMs - 1, kind, "")
            val stale = page.entries.filter { it.part == part && it.key in page.plan.kept && it.key !in replaced }
            store.save(note.copy(text = (rows.map { it.text } + (stale + held).map { it.text }).joinToString("\n") { it.replace("\u000b", " ") }))
            notes.drop(1).forEach { store.save(it.copy(text = "")) }
            store.forget(diary.date, notes.map { it.key } + note.key)
            rows.forEachIndexed { at, row ->
                if (row.state != State.ADDED) {
                    val was = if (row.state == State.CHANGED) row.before else row.text
                    store.share(diary.date, "${note.key}:$at", SharedLine(was, if (row.state == State.CHANGED) "" else row.text.replace("\u000b", " ")))
                }
            }
            held.indices.forEach { store.tick(diary.date, "${note.key}:${rows.size + stale.size + it}", false) }
        }
    }
}
