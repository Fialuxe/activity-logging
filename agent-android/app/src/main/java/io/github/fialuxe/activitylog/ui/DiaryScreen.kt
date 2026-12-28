// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog.ui

import android.graphics.Bitmap
import android.net.Uri
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import io.github.fialuxe.activitylog.Diary
import io.github.fialuxe.activitylog.Fact
import io.github.fialuxe.activitylog.Line
import io.github.fialuxe.activitylog.Note
import io.github.fialuxe.activitylog.NoteKind
import io.github.fialuxe.activitylog.Where
import io.github.fialuxe.activitylog.hhmm
import io.github.fialuxe.activitylog.key
import io.github.fialuxe.activitylog.writtenTime
import java.time.LocalDate

/** What still keeps the diary from filling itself in. */
data class Setup(val title: String, val text: String, val action: String, val onAction: () -> Unit, val onDismiss: () -> Unit)

data class DiaryState(
    val date: LocalDate,
    val today: LocalDate,
    val diary: Diary?,
    val notice: Notice? = null,
    val setup: Setup? = null,
    val copied: Boolean = false,
)

class DiaryActions(
    val onDate: (LocalDate) -> Unit = {},
    /** A line as it now reads. An empty text takes it out. */
    val onWrite: (Line, Long, String) -> Unit = { _, _, _ -> },
    /** All of 思ったこと or 質問, as one text. */
    val onWords: (NoteKind, String) -> Unit = { _, _ -> },
    val onCopy: () -> Unit = {},
    val onShare: () -> Unit = {},
    /** Choose which apps may be named. */
    val onApps: () -> Unit = {},
    val thumbnail: suspend (Uri) -> Bitmap? = { null },
)

/** Places and notes are kept for good, so the diary looks back further. */
const val DIARY_DAYS = 60L

/**
 * The day as a page to write on. The phone fills in what it noticed, quietly;
 * the owner writes anywhere, and what they wrote is in full ink.
 */
@Composable
fun DiaryScreen(state: DiaryState, actions: DiaryActions, writeNow: Boolean = false, onWriting: () -> Unit = {}) {
    // A new line lives here until it has words; then it comes back in the diary under the same key.
    var draft by remember(state.date) { mutableStateOf<Line?>(null) }
    val focus = LocalFocusManager.current
    val diary = state.diary
    fun begin(atMs: Long, text: String = "") {
        val id = System.currentTimeMillis()
        val note = Note(id, atMs, NoteKind.DID, "")
        draft = Line(atMs, text, note.key, note = note, timed = diary == null || !diary.isUntimed(atMs))
    }
    LaunchedEffect(writeNow, diary != null) {
        if (writeNow && diary != null) {
            begin(diary.timeOfNew(System.currentTimeMillis()))
            onWriting()
        }
    }
    Column(Modifier.fillMaxSize()) {
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 20.dp)) {
            DateBar(state.date, state.today, DIARY_DAYS) { focus.clearFocus(); actions.onDate(it) }
            state.notice?.let { NoticeBar(it) }
            state.setup?.let { SetupCard(it) }
            if (diary != null) {
                for (event in diary.allDay) {
                    Text(event, Modifier.padding(top = 8.dp), fontSize = 20.sp, lineHeight = 28.sp)
                }
                Spacer(Modifier.height(12.dp))
                val pending = draft?.takeIf { new -> diary.lines.none { it.key == new.key } }
                // sortedBy keeps the order of equals: a line added below another stays there.
                val lines = if (pending == null) diary.lines else (diary.lines + pending).sortedBy { it.atMs }
                if (lines.isEmpty()) {
                    Text("まだ何もありません。", color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                var before = diary.opening
                for (line in lines) {
                    val shown = if (line === pending) line.copy(where = before) else line
                    key(line.key) {
                        Entry(shown, before, diary.startMs, line === pending, actions) { rest -> begin(line.atMs, rest) }
                    }
                    before = shown.where
                }
                Facts(diary.facts, actions.onApps)
                key(state.date, "feel") { Words("思ったこと・感じたこと", diary.feelings) { actions.onWords(NoteKind.FEEL, it) } }
                key(state.date, "ask") { Words("質問など", diary.questions) { actions.onWords(NoteKind.ASK, it) } }
                Row(Modifier.padding(top = 28.dp), verticalAlignment = Alignment.CenterVertically) {
                    Button({ focus.clearFocus(); actions.onCopy() }, Modifier.weight(1f).heightIn(min = 48.dp)) {
                        Text(if (state.copied) "✓ コピーしました" else "日報をコピー")
                    }
                    TextButton({ focus.clearFocus(); actions.onShare() }, Modifier.padding(start = 8.dp)) { Text("共有") }
                }
            }
            Spacer(Modifier.height(24.dp))
        }
        if (diary != null) {
            Box(
                Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceContainer)
                    .clickable(role = Role.Button) { focus.clearFocus(); begin(diary.timeOfNew(System.currentTimeMillis())) }
                    .heightIn(min = 56.dp).padding(horizontal = 20.dp),
                contentAlignment = Alignment.CenterStart,
            ) { Text(if (state.date == state.today) "＋ いまのことを書く" else "＋ 書き足す", fontSize = 17.sp) }
        }
    }
}

@Composable
private fun SetupCard(setup: Setup) {
    Column(
        Modifier.fillMaxWidth().padding(top = 4.dp).clip(RoundedCornerShape(12.dp))
            .background(MaterialTheme.colorScheme.surfaceContainer)
            .padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 8.dp),
    ) {
        Text(setup.title, fontSize = 17.sp, lineHeight = 25.sp)
        Text(
            setup.text, Modifier.padding(top = 4.dp, bottom = 8.dp), fontSize = 14.sp, lineHeight = 21.sp,
            color = MaterialTheme.colorScheme.onSurfaceVariant)
        Row(verticalAlignment = Alignment.CenterVertically) {
            Button(setup.onAction, Modifier.heightIn(min = 48.dp)) { Text(setup.action) }
            TextButton(setup.onDismiss, Modifier.padding(start = 8.dp)) {
                Text("今後は出さない", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

@Composable
private fun Entry(
    line: Line, before: Where, dayStartMs: Long, fresh: Boolean, actions: DiaryActions, onBreak: (String) -> Unit,
) {
    val own = line.note != null || line.edited
    val colors = MaterialTheme.colorScheme
    val ink = if (own) colors.onSurface else colors.onSurfaceVariant
    val written = if (line.timed) hhmm(line.atMs) else ""
    var time by remember(line.atMs) { mutableStateOf(written) }
    var text by remember(line.text) { mutableStateOf(line.text) }
    val focusRequester = remember { FocusRequester() }
    if (fresh) LaunchedEffect(Unit) { focusRequester.requestFocus() }

    val leaving = OnLeaving { left ->
        if (left) {
            val typed = writtenTime(text, dayStartMs)
            val atMs = typed?.first ?: writtenTime("$time .", dayStartMs)?.first?.takeIf { time != written } ?: line.atMs
            val words = typed?.second ?: text.trim()
            if (words != line.text || atMs != line.atMs) actions.onWrite(line, atMs, words)
        }
    }
    Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min).then(leaving)) {
        BasicTextField(
            time, { new -> time = new.filter(Char::isDigit).take(4) },
            Modifier.width(46.dp).alignByBaseline().semantics { contentDescription = "時刻" }, singleLine = true,
            textStyle = TextStyle(fontSize = 15.sp, lineHeight = 24.sp, color = ink, fontFeatureSettings = "tnum"),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Next),
            cursorBrush = SolidColor(colors.onSurface))
        Rail(before, line.where, own)
        Column(Modifier.weight(1f).alignByBaseline().padding(start = 12.dp, top = 9.dp, bottom = 9.dp)) {
            BasicTextField(
                text, { new ->
                    // Return ends the line, as on paper; pasted text keeps its own breaks.
                    val at = new.indexOf('\n')
                    if (new.length == text.length + 1 && new.count { it == '\n' } == text.count { it == '\n' } + 1) {
                        text = new.substring(0, at)
                        if (text.isNotBlank()) onBreak(new.substring(at + 1))
                    } else {
                        text = new
                    }
                },
                Modifier.fillMaxWidth().focusRequester(focusRequester),
                textStyle = TextStyle(
                    fontSize = if (own) 17.sp else 15.sp, lineHeight = if (own) 27.sp else 24.sp, color = ink),
                cursorBrush = SolidColor(colors.onSurface))
            if (line.photos.isNotEmpty()) {
                Row(
                    Modifier.padding(top = 8.dp).horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (photo in line.photos.take(PHOTOS_SHOWN)) Thumbnail(photo.uri, actions.thumbnail)
                }
            }
        }
    }
}

/**
 * Calls [save] with true whenever writing here ends: the cursor goes
 * elsewhere, the app goes to the back, or the page is turned.
 */
@Composable
private fun OnLeaving(save: (Boolean) -> Unit): Modifier {
    val latest by rememberUpdatedState(save)
    var writing by remember { mutableStateOf(false) }
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { latest(writing) }
    DisposableEffect(Unit) { onDispose { latest(writing) } }
    return Modifier.onFocusChanged {
        if (writing && !it.hasFocus) latest(true)
        writing = it.hasFocus
    }
}

/** Where the owner was: thin at home, dotted on the way, heavy elsewhere. */
@Composable
private fun Rail(before: Where, after: Where, own: Boolean) {
    val ink = MaterialTheme.colorScheme.onSurface
    val faint = MaterialTheme.colorScheme.outline
    Canvas(Modifier.width(12.dp).fillMaxHeight()) {
        val joint = Offset(center.x, 9.dp.toPx() + 13.sp.toPx())
        fun DrawScope.stretch(where: Where, from: Offset, to: Offset) = when (where) {
            Where.UNKNOWN -> Unit
            Where.HOME -> drawLine(faint, from, to, 1.dp.toPx())
            Where.OUT -> drawLine(ink, from, to, 4.dp.toPx())
            Where.MOVING -> drawLine(
                ink, from, to, 3.dp.toPx(), StrokeCap.Round,
                PathEffect.dashPathEffect(floatArrayOf(0.1f, 8.dp.toPx())))
        }
        stretch(before, Offset(center.x, 0f), joint)
        stretch(after, joint, Offset(center.x, size.height))
        if (own) drawCircle(ink, 5.dp.toPx(), joint)
    }
}

@Composable
private fun Thumbnail(uri: Uri, load: suspend (Uri) -> Bitmap?) {
    val image by produceState<Bitmap?>(null, uri) { value = load(uri) }
    Box(Modifier.size(72.dp).clip(RoundedCornerShape(6.dp)).background(LocalInks.current.thread)) {
        image?.let { Image(it.asImageBitmap(), null, Modifier.fillMaxSize(), contentScale = ContentScale.Crop) }
    }
}

@Composable
private fun Facts(facts: List<Fact>, onApps: () -> Unit) {
    if (facts.isEmpty()) return
    Column(
        Modifier.fillMaxWidth().padding(top = 16.dp).clip(RoundedCornerShape(10.dp))
            .background(MaterialTheme.colorScheme.surfaceContainer).padding(horizontal = 14.dp, vertical = 10.dp),
    ) {
        for ((name, value, _) in facts) {
            Column(Modifier.padding(vertical = 5.dp)) {
                Text(name, fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(value, fontSize = 15.sp, lineHeight = 22.sp)
                if (name == "スマホ") TextButton(onApps, Modifier.offset(x = (-12).dp)) { Text("名前を見せるアプリを選ぶ") }
            }
        }
    }
}

@Composable
private fun Words(title: String, notes: List<Note>, onWrite: (String) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val saved = notes.joinToString("\n") { it.text }
    var text by remember(saved) { mutableStateOf(saved) }
    Text("【$title】", Modifier.padding(top = 24.dp, bottom = 4.dp).offset(x = (-7).dp), fontSize = 15.sp)
    BasicTextField(
        text, { text = it },
        Modifier.fillMaxWidth().then(OnLeaving { if (it && text.trim() != saved) onWrite(text.trim()) })
            .semantics { contentDescription = title },
        textStyle = TextStyle(fontSize = 17.sp, lineHeight = 27.sp, color = colors.onSurface),
        cursorBrush = SolidColor(colors.onSurface),
        decorationBox = { field ->
            Box(Modifier.heightIn(min = 48.dp).padding(vertical = 8.dp)) {
                if (text.isEmpty()) Text("ここに書く", fontSize = 17.sp, lineHeight = 27.sp, color = colors.onSurfaceVariant)
                field()
            }
        })
}

private const val PHOTOS_SHOWN = 12
