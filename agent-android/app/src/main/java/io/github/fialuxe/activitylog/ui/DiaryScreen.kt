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
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.fialuxe.activitylog.Diary
import io.github.fialuxe.activitylog.Line
import io.github.fialuxe.activitylog.Note
import io.github.fialuxe.activitylog.NoteKind
import io.github.fialuxe.activitylog.Place
import io.github.fialuxe.activitylog.Where
import io.github.fialuxe.activitylog.hhmm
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
    val onAdd: (NoteKind, String) -> Unit = { _, _ -> },
    /** An empty text removes the note. */
    val onEdit: (Note, String) -> Unit = { _, _ -> },
    val onRename: (Place, String) -> Unit = { _, _ -> },
    val onCopy: () -> Unit = {},
    val onShare: () -> Unit = {},
    val thumbnail: suspend (Uri) -> Bitmap? = { null },
)

/** Places and notes are kept for good, so the diary looks back further. */
const val DIARY_DAYS = 60L

/**
 * The day as the owner writes it. What the phone noticed stays quiet;
 * what the owner wrote is in full ink.
 */
@Composable
fun DiaryScreen(state: DiaryState, actions: DiaryActions, focusNote: Boolean = false) {
    var editing by remember(state.date) { mutableStateOf<Note?>(null) }
    var naming by remember(state.date) { mutableStateOf<Place?>(null) }
    Column(Modifier.fillMaxSize()) {
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 20.dp)) {
            DateBar(state.date, state.today, DIARY_DAYS, actions.onDate)
            state.notice?.let { NoticeBar(it) }
            state.setup?.let { SetupCard(it) }
            val diary = state.diary
            if (diary != null) {
                for (event in diary.allDay) {
                    Text(event, Modifier.padding(top = 8.dp), fontSize = 20.sp, lineHeight = 28.sp)
                }
                Spacer(Modifier.height(12.dp))
                if (diary.lines.isEmpty()) {
                    Text("まだ何もありません。", color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                var before = diary.opening
                for (line in diary.lines) {
                    Entry(line, before, actions.thumbnail, onNote = { editing = it }, onPlace = { naming = it })
                    before = line.where
                }
                Facts(diary.facts)
                Words("思ったこと・感じたこと", diary.feelings) { editing = it }
                Words("質問など", diary.questions) { editing = it }
                Row(Modifier.padding(top = 28.dp), verticalAlignment = Alignment.CenterVertically) {
                    Button(actions.onCopy, Modifier.weight(1f).heightIn(min = 48.dp)) {
                        Text(if (state.copied) "✓ コピーしました" else "日報をコピー")
                    }
                    TextButton(actions.onShare, Modifier.padding(start = 8.dp)) { Text("共有") }
                }
            }
            Spacer(Modifier.height(24.dp))
        }
        Composer(focusNote, actions.onAdd)
    }
    editing?.let { note ->
        Edit(
            "書き直す", if (note.kind == NoteKind.FEEL || note.kind == NoteKind.ASK) note.text else
                "${hhmm(note.atMs)} ${note.text}",
            remove = { actions.onEdit(note, ""); editing = null },
            save = { actions.onEdit(note, it); editing = null }, close = { editing = null })
    }
    naming?.let { place ->
        Edit(
            "この場所の名前", place.name, remove = null,
            save = { actions.onRename(place, it); naming = null }, close = { naming = null })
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
    line: Line, before: Where, thumbnail: suspend (Uri) -> Bitmap?,
    onNote: (Note) -> Unit, onPlace: (Place) -> Unit,
) {
    val own = line.note != null
    val colors = MaterialTheme.colorScheme
    val tap = when {
        line.note != null -> Modifier.clickable(role = Role.Button) { onNote(line.note) }
        line.place != null && !line.place.home -> Modifier.clickable(role = Role.Button) { onPlace(line.place) }
        else -> Modifier
    }
    Row(Modifier.fillMaxWidth().height(IntrinsicSize.Min).then(tap)) {
        Text(
            if (line.timed) hhmm(line.atMs) else "", Modifier.width(46.dp).alignByBaseline(), fontSize = 15.sp,
            lineHeight = 24.sp, color = if (own) colors.onSurface else colors.onSurfaceVariant,
            style = TextStyle(fontFeatureSettings = "tnum"))
        Rail(before, line.where, own)
        Column(Modifier.weight(1f).alignByBaseline().padding(start = 12.dp, top = 9.dp, bottom = 9.dp)) {
            val spoken = line.note?.let { it.kind.prefix + it.text }
            Text(
                spoken ?: line.text, fontSize = if (own) 17.sp else 15.sp, lineHeight = if (own) 27.sp else 24.sp,
                color = if (own) colors.onSurface else colors.onSurfaceVariant)
            if (line.photos.isNotEmpty()) {
                Row(
                    Modifier.padding(top = 8.dp).horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (photo in line.photos.take(PHOTOS_SHOWN)) Thumbnail(photo.uri, thumbnail)
                }
            }
        }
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
private fun Facts(facts: List<Pair<String, String>>) {
    if (facts.isEmpty()) return
    Column(
        Modifier.fillMaxWidth().padding(top = 16.dp).clip(RoundedCornerShape(10.dp))
            .background(MaterialTheme.colorScheme.surfaceContainer).padding(horizontal = 14.dp, vertical = 10.dp),
    ) {
        for ((name, value) in facts) {
            Column(Modifier.padding(vertical = 5.dp)) {
                Text(name, fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(value, fontSize = 15.sp, lineHeight = 22.sp)
            }
        }
    }
}

@Composable
private fun Words(title: String, notes: List<Note>, onNote: (Note) -> Unit) {
    Text("【$title】", Modifier.padding(top = 24.dp, bottom = 4.dp).offset(x = (-7).dp), fontSize = 15.sp)
    for (note in notes) {
        Text(
            note.text, Modifier.fillMaxWidth().clickable(role = Role.Button) { onNote(note) }.padding(vertical = 8.dp),
            fontSize = 17.sp, lineHeight = 27.sp)
    }
    if (notes.isEmpty()) Text("まだ書いていません", fontSize = 14.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
private fun Composer(focus: Boolean, onAdd: (NoteKind, String) -> Unit) {
    var kind by rememberSaveable { mutableStateOf(NoteKind.DID) }
    var text by rememberSaveable { mutableStateOf("") }
    val focusRequester = remember { FocusRequester() }
    val colors = MaterialTheme.colorScheme
    if (focus) LaunchedEffect(Unit) { focusRequester.requestFocus() }
    Column(Modifier.fillMaxWidth().background(colors.surfaceContainer).padding(top = 4.dp, bottom = 6.dp)) {
        Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 11.dp)) {
            for (option in NoteKind.entries) {
                Box(
                    Modifier.heightIn(min = 44.dp).clickable(role = Role.RadioButton) { kind = option }
                        .padding(horizontal = 1.dp).semantics { selected = option == kind },
                    contentAlignment = Alignment.Center,
                ) {
                    val chosen = option == kind
                    Text(
                        option.label,
                        Modifier.clip(RoundedCornerShape(14.dp))
                            .background(if (chosen) colors.primary else colors.surfaceContainer)
                            .padding(horizontal = 10.dp, vertical = 4.dp),
                        fontSize = 13.sp, color = if (chosen) colors.onPrimary else colors.onSurfaceVariant)
                }
            }
        }
        Row(Modifier.padding(start = 20.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.weight(1f).padding(vertical = 10.dp)) {
                if (text.isEmpty()) Text("ひとこと（例：1530 休憩）", fontSize = 17.sp, color = colors.onSurfaceVariant)
                BasicTextField(
                    text, { text = it }, Modifier.fillMaxWidth().focusRequester(focusRequester), maxLines = 6,
                    textStyle = TextStyle(fontSize = 17.sp, lineHeight = 25.sp, color = colors.onSurface),
                    cursorBrush = SolidColor(colors.onSurface))
            }
            TextButton({ onAdd(kind, text); text = ""; kind = NoteKind.DID }, enabled = text.isNotBlank()) { Text("足す") }
        }
    }
}

@Composable
private fun Edit(title: String, initial: String, remove: (() -> Unit)?, save: (String) -> Unit, close: () -> Unit) {
    var text by remember { mutableStateOf(initial) }
    AlertDialog(
        onDismissRequest = close, title = { Text(title, fontSize = 18.sp) },
        text = { OutlinedTextField(text, { text = it }, Modifier.fillMaxWidth()) },
        confirmButton = { TextButton({ save(text) }, enabled = text.isNotBlank()) { Text("保存") } },
        dismissButton = { if (remove != null) TextButton(remove) { Text("消す") } else TextButton(close) { Text("やめる") } })
}

private const val PHOTOS_SHOWN = 12
