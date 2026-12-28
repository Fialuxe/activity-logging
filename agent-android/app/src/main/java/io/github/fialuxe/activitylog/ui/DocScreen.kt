// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.fialuxe.activitylog.Doc
import io.github.fialuxe.activitylog.Doc.State
import io.github.fialuxe.activitylog.DocPage
import java.time.LocalDate

data class DocState(
    val date: LocalDate,
    val today: LocalDate,
    val connected: Boolean,
    /** Null while it is being read. */
    val page: DocPage? = null,
    val busy: Boolean = false,
    val notice: Notice? = null,
)

class DocActions(
    val onDate: (LocalDate) -> Unit = {},
    val onConnect: () -> Unit = {},
    val onOpen: () -> Unit = {},
    val onReload: () -> Unit = {},
    val onTick: (key: String, ticked: Boolean) -> Unit = { _, _ -> },
    val onSend: () -> Unit = {},
    val onTakeIn: () -> Unit = {},
)

/** The day as the document will read once the button is pressed, with what was said about it. */
@Composable
fun DocScreen(state: DocState, actions: DocActions) {
    if (!state.connected) return Connect(state, actions)
    val page = state.page
    Column(Modifier.fillMaxSize()) {
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 20.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f)) { DateBar(state.date, state.today, DOC_DAYS, actions.onDate) }
                TextButton(actions.onReload, Modifier.offset(x = 12.dp), enabled = !state.busy) {
                    Text(if (state.busy) "読んでいます" else "読み直す")
                }
            }
            state.notice?.let { NoticeBar(it) }
            if (page != null) {
                TextButton(actions.onOpen, Modifier.offset(x = (-12).dp)) { Text("${page.doc.title.ifBlank { "ドキュメント" }} ↗", maxLines = 1) }
                if (page.theirs.isNotEmpty()) TakeIn(page.theirs.size, state.busy, actions.onTakeIn)
                if (page.changes.isNotEmpty()) Text(
                    "濃い行が、これから出る行です。", Modifier.padding(vertical = 4.dp), fontSize = 13.sp,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (page.rows.isEmpty()) {
                    Text("この日はまだ何もありません。", Modifier.padding(top = 12.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                for (part in Doc.Part.entries) {
                    val rows = page.rows.filter { it.part == part }
                    if (rows.isEmpty()) continue
                    if (part.title.isNotEmpty()) Text(part.title, Modifier.padding(top = 22.dp, bottom = 4.dp).offset(x = (-7).dp), fontSize = 15.sp)
                    rows.forEach { RowOf(it, actions.onTick) }
                }
                if (page.held.isNotEmpty()) {
                    Text("出さない行", Modifier.padding(top = 28.dp, bottom = 4.dp), fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    page.held.forEach { entry -> Ticked(false, { actions.onTick(entry.key, it) }) { Words(entry.text, quiet = true) } }
                }
                Advised(page.doc.advisedDates() - state.date, actions.onDate)
            }
            Spacer(Modifier.height(24.dp))
        }
        if (page != null) {
            Box(Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceContainer).padding(horizontal = 20.dp, vertical = 10.dp)) {
                val count = page.changes.size
                Button(actions.onSend, Modifier.fillMaxWidth().heightIn(min = 48.dp), enabled = count > 0 && !state.busy) {
                    Text(if (count > 0) "ドキュメントに出す（${count}行）" else "ドキュメントに出すものはありません")
                }
            }
        }
    }
}

@Composable
private fun Connect(state: DocState, actions: DocActions) {
    val quiet = MaterialTheme.colorScheme.onSurfaceVariant
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp)) {
        state.notice?.let { NoticeBar(it) }
        Text("日報のドキュメントとつなぐ", Modifier.padding(top = 24.dp), fontSize = 22.sp, lineHeight = 32.sp, fontWeight = FontWeight.Bold)
        Text(
            "ドキュメントをここで読み、もらった助言をその行の下で見られます。アプリの日報を出すことも、ドキュメントに書いた行を取り込むこともできます。",
            Modifier.padding(top = 12.dp), fontSize = 16.sp, lineHeight = 26.sp)
        Text(
            "許可するのは、選んだ1つのファイルだけです。中身はGoogleとこのスマホの間だけでやりとりし、ボタンを押すまで何も書き込みません。",
            Modifier.padding(top = 12.dp), fontSize = 14.sp, lineHeight = 22.sp, color = quiet)
        Button(actions.onConnect, Modifier.fillMaxWidth().padding(top = 24.dp).heightIn(min = 48.dp), enabled = !state.busy) {
            Text(if (state.busy) "開いています" else "ドキュメントを選ぶ")
        }
    }
}

@Composable
private fun TakeIn(count: Int, busy: Boolean, onTakeIn: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().padding(top = 4.dp, bottom = 8.dp).clip(RoundedCornerShape(12.dp))
            .background(MaterialTheme.colorScheme.surfaceContainer).padding(start = 16.dp, top = 6.dp, bottom = 6.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text("Docsにだけある行 ${count}つ", Modifier.weight(1f), fontSize = 15.sp, lineHeight = 22.sp)
        TextButton(onTakeIn, enabled = !busy) { Text("アプリに取り込む") }
    }
}

@Composable
private fun RowOf(row: Doc.Row, onTick: (String, Boolean) -> Unit) {
    val key = row.key
    if (row.text.isNotEmpty()) {
        val words: @Composable () -> Unit = {
            Column {
                if (row.state == State.CHANGED) Words(row.before, quiet = true, gone = true)
                Words(row.text, quiet = row.state != State.ADDED && row.state != State.CHANGED, gone = row.state == State.REMOVED)
            }
        }
        if (key != null) Ticked(true, { onTick(key, it) }, words) else Row(Modifier.fillMaxWidth().heightIn(min = 44.dp)) {
            Box(Modifier.width(MARK), Alignment.TopStart) {
                Text(if (row.state == State.REMOVED) "消す" else "", Modifier.padding(top = 11.dp), fontSize = 12.sp)
            }
            Box(Modifier.weight(1f).padding(vertical = 9.dp)) { words() }
        }
    }
    row.threads.filter { it.open }.forEach { Advice(it) }
}

@Composable
private fun Ticked(ticked: Boolean, onTick: (Boolean) -> Unit, words: @Composable () -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 44.dp).toggleable(ticked, role = Role.Checkbox, onValueChange = onTick)) {
        Box(Modifier.width(MARK)) {
            Checkbox(ticked, null, Modifier.padding(top = 10.dp))
        }
        Column(Modifier.weight(1f).padding(vertical = 9.dp)) {
            words()
        }
    }
}

@Composable
private fun Words(text: String, quiet: Boolean, gone: Boolean = false) = Text(
    text.replace('\u000b', '\n'), fontSize = 16.sp, lineHeight = 25.sp,
    color = if (quiet) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
    textDecoration = if (gone) TextDecoration.LineThrough else null)

/** What somebody wrote beside the line above. */
@Composable
private fun Advice(thread: Doc.Thread) {
    Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min).padding(start = MARK, top = 2.dp, bottom = 12.dp)) {
        Box(Modifier.width(3.dp).fillMaxHeight().background(MaterialTheme.colorScheme.onSurface))
        Column(Modifier.padding(start = 12.dp)) {
            thread.posts.forEachIndexed { at, post ->
                Text(
                    post.by, Modifier.padding(top = if (at > 0) 10.dp else 0.dp), fontSize = 12.sp,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(post.text, fontSize = 16.sp, lineHeight = 26.sp)
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Advised(dates: List<LocalDate>, onDate: (LocalDate) -> Unit) {
    if (dates.isEmpty()) return
    Text(
        "ほかに助言のある日", Modifier.padding(top = 28.dp), fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
    FlowRow(Modifier.offset(x = (-12).dp)) {
        for (date in dates.take(ADVISED_SHOWN)) TextButton({ onDate(date) }) { Text("${date.monthValue}/${date.dayOfMonth}") }
    }
}

private val MARK = 34.dp
private const val DOC_DAYS = 400L
private const val ADVISED_SHOWN = 12
