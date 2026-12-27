// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import io.github.fialuxe.activitylog.AppTotal
import io.github.fialuxe.activitylog.Cluster
import io.github.fialuxe.activitylog.Day
import io.github.fialuxe.activitylog.Session
import java.time.LocalDate

/** Something the owner has to act on, and what doing so is called. */
data class Notice(val text: String, val action: String?, val onAction: () -> Unit = {})

data class DayState(
    val date: LocalDate,
    val today: LocalDate,
    val nowMs: Long,
    val day: Day?,
    val lastSentMs: Long,
    val sending: Boolean = false,
    val notice: Notice? = null,
)

/** Android keeps detailed events for about this long. */
const val DAYS_KEPT = 7L
private const val APPS_SHOWN = 6

@Composable
fun DayScreen(state: DayState, onDate: (LocalDate) -> Unit, onSend: () -> Unit, onSettings: () -> Unit) {
    var selected by remember(state.date) { mutableStateOf<Session?>(null) }
    var allApps by remember(state.date) { mutableStateOf(false) }
    Column(
        Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .verticalScroll(rememberScrollState())
            .safeDrawingPadding()
            .padding(horizontal = 20.dp),
    ) {
        DateBar(state, onDate, onSettings)
        state.notice?.let { NoticeBar(it) }
        val day = state.day
        if (day != null) {
            Hero(day)
            Spacer(Modifier.height(20.dp))
            if (day.sessions.isEmpty()) {
                Text("この日の利用は、端末に残っていません。", color = MaterialTheme.colorScheme.onSurfaceVariant)
            } else {
                Weave(day, state.nowMs, selected, onSelect = { selected = if (selected == it) null else it })
                Reading(day, selected)
                Clusters(day)
                Spacer(Modifier.height(20.dp))
                Apps(if (allApps) day.apps else day.apps.take(APPS_SHOWN), day.apps.first().durationMs)
                val hidden = day.apps.size - APPS_SHOWN
                if (hidden > 0 && !allApps) {
                    TextButton(onClick = { allApps = true }, Modifier.offset(x = (-12).dp)) { Text("ほか${hidden}件を見る") }
                }
            }
        }
        Spacer(Modifier.height(20.dp))
        SendBar(state, onSend)
        Spacer(Modifier.height(16.dp))
    }
}

@Composable
private fun DateBar(state: DayState, onDate: (LocalDate) -> Unit, onSettings: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(top = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Step("‹", "前の日", state.date > state.today.minusDays(DAYS_KEPT), Modifier.offset(x = (-16).dp)) {
            onDate(state.date.minusDays(1))
        }
        Text(
            if (state.date == state.today) "今日" else dateLabel(state.date),
            Modifier.offset(x = (-12).dp), fontSize = 16.sp)
        Step("›", "次の日", state.date < state.today, Modifier.offset(x = (-8).dp)) {
            onDate(state.date.plusDays(1))
        }
        Spacer(Modifier.weight(1f))
        TextButton(onSettings, Modifier.offset(x = 12.dp)) {
            Text("設定", color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
private fun Step(symbol: String, name: String, enabled: Boolean, modifier: Modifier, onClick: () -> Unit) {
    Box(
        modifier
            .size(48.dp)
            .clip(CircleShape)
            .clickable(enabled = enabled, onClick = onClick)
            .semantics { contentDescription = name },
        contentAlignment = Alignment.Center,
    ) {
        Text(symbol, fontSize = 26.sp, color = MaterialTheme.colorScheme.onSurface.copy(alpha = if (enabled) 1f else 0.25f))
    }
}

@Composable
private fun NoticeBar(notice: Notice) {
    Row(
        Modifier
            .fillMaxWidth()
            .padding(top = 4.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(MaterialTheme.colorScheme.surfaceContainer)
            .padding(start = 14.dp, end = 4.dp)
            .heightIn(min = 52.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            "! ${notice.text}", Modifier.weight(1f).padding(vertical = 10.dp),
            color = LocalInks.current.attention, fontSize = 14.sp, lineHeight = 20.sp)
        if (notice.action != null) TextButton(notice.onAction) { Text(notice.action) }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Hero(day: Day) {
    val quiet = MaterialTheme.colorScheme.onSurfaceVariant
    Text(
        buildAnnotatedString {
            for (char in duration(day.totalMs)) {
                if (char.isDigit()) append(char) else withStyle(SpanStyle(fontSize = 24.sp)) { append(char) }
            }
        },
        Modifier.padding(top = 12.dp),
        fontSize = 64.sp, lineHeight = 72.sp, fontWeight = FontWeight.Bold, letterSpacing = (-0.02).em)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
        Text("スマホを使っていた時間", color = quiet, fontSize = 14.sp)
        Text("ロック解除 ${day.unlocks}回", color = quiet, fontSize = 14.sp)
    }
}

/** What the cloth says in words: the touched thread, or the longest one. */
@Composable
private fun Reading(day: Day, selected: Session?) {
    val session = selected ?: day.sessions.maxBy { it.durationMs }
    Row(
        Modifier.fillMaxWidth().padding(vertical = 14.dp).semantics { liveRegion = LiveRegionMode.Polite },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Dot(LocalInks.current.of(session.cluster))
        Column(Modifier.weight(1f).padding(start = 10.dp)) {
            Text(session.app, fontSize = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(
                (if (selected == null) "いちばん長い利用 " else "") + "${clock(session.startMs)}–${clock(session.endMs)}",
                fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Text(duration(session.durationMs), Modifier.padding(start = 12.dp), fontSize = 16.sp)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Clusters(day: Day) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for (cluster in Cluster.entries) {
            val spent = day.clusters[cluster] ?: continue
            Row(verticalAlignment = Alignment.CenterVertically) {
                Dot(LocalInks.current.of(cluster))
                Text(
                    "${cluster.label} ${duration(spent)}", Modifier.padding(start = 6.dp),
                    fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

@Composable
private fun Apps(apps: List<AppTotal>, longestMs: Long) {
    for (app in apps) {
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        Column(Modifier.padding(vertical = 11.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(app.app, Modifier.weight(1f), fontSize = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(duration(app.durationMs), Modifier.padding(start = 12.dp), fontSize = 16.sp)
            }
            Box(
                Modifier
                    .padding(top = 7.dp)
                    .fillMaxWidth((app.durationMs.toFloat() / longestMs).coerceIn(0.01f, 1f))
                    .height(4.dp)
                    .clip(RoundedCornerShape(2.dp))
                    .background(LocalInks.current.of(app.cluster)))
        }
    }
}

@Composable
private fun SendBar(state: DayState, onSend: () -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(
            when {
                state.sending -> "送信しています"
                state.lastSentMs == 0L -> "まだ送信していません"
                else -> "${ago(state.lastSentMs, state.nowMs)}に送信　カレンダー反映は0時と12時"
            },
            Modifier.weight(1f), fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
        TextButton(onSend, Modifier.offset(x = 12.dp), enabled = !state.sending) { Text("今すぐ送る") }
    }
}

@Composable
private fun Dot(color: Color) = Box(Modifier.size(8.dp).clip(CircleShape).background(color))
