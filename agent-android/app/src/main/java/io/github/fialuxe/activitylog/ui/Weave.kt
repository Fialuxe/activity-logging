// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.fialuxe.activitylog.Day
import io.github.fialuxe.activitylog.Session
import kotlin.math.abs

private const val HOUR_MS = 3_600_000L
private const val HOURS = 24
private val ROW = 13.dp
private val THREAD = 9.dp
private val GUTTER_GAP = 8.dp

/**
 * The day as cloth: 24 threads of one hour each, midnight at the top,
 * coloured where the phone was in use. Habits show as vertical and
 * horizontal patterns that a list of times would hide.
 */
@Composable
fun Weave(day: Day, nowMs: Long, selected: Session?, onSelect: (Session) -> Unit, modifier: Modifier = Modifier) {
    val inks = LocalInks.current
    val label = TextStyle(color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 11.sp)
    val measurer = rememberTextMeasurer()
    val marks = remember(label) { (0 until HOURS step 6).associateWith { measurer.measure("${it}時", label) } }
    val gutter = marks.values.maxOf { it.size.width }
    val summary = "1日の利用。合計${duration(day.totalMs)}、${day.sessions.size}回"

    Canvas(
        modifier
            .fillMaxWidth()
            .height(ROW * HOURS)
            .semantics { contentDescription = summary }
            .pointerInput(day, gutter) {
                awaitEachGesture {
                    val down = awaitFirstDown()
                    val left = gutter + GUTTER_GAP.toPx()
                    val hour = (down.position.y / ROW.toPx()).toInt().coerceIn(0, HOURS - 1)
                    val part = ((down.position.x - left) / (size.width - left)).coerceIn(0f, 1f)
                    val at = day.startMs + hour * HOUR_MS + (part * HOUR_MS).toLong()
                    // Threads are thinner than a finger, so the closest use answers.
                    day.sessions.minByOrNull { distance(it, at) }
                        ?.takeIf { distance(it, at) < REACH_MS }
                        ?.let(onSelect)
                }
            },
    ) {
        val left = gutter + GUTTER_GAP.toPx()
        val width = size.width - left
        for (hour in 0 until HOURS) {
            val startMs = day.startMs + hour * HOUR_MS
            // Hours that have not happened yet stay empty, not unused.
            val elapsed = ((nowMs - startMs).toFloat() / HOUR_MS).coerceIn(0f, 1f)
            if (elapsed > 0f) thread(hour, left, width * elapsed, inks.thread)
        }
        for (session in day.sessions) {
            val dimmed = selected != null && session != selected
            val ink = inks.of(session.cluster).copy(alpha = if (dimmed) 0.38f else 1f)
            val lastHour = ((session.endMs - 1 - day.startMs) / HOUR_MS).toInt()
            for (hour in ((session.startMs - day.startMs) / HOUR_MS).toInt()..minOf(lastHour, HOURS - 1)) {
                val rowMs = day.startMs + hour * HOUR_MS
                val from = (session.startMs - rowMs).coerceAtLeast(0).toFloat() / HOUR_MS
                val to = (session.endMs - rowMs).coerceAtMost(HOUR_MS).toFloat() / HOUR_MS
                thread(hour, left + width * from, (width * (to - from)).coerceAtLeast(1.5.dp.toPx()), ink)
            }
        }
        for ((hour, text) in marks) {
            drawText(text, topLeft = Offset(0f, (hour + 0.5f) * ROW.toPx() - text.size.height / 2f))
        }
    }
}

private fun DrawScope.thread(hour: Int, x: Float, width: Float, color: Color) = drawRoundRect(
    color = color,
    topLeft = Offset(x, hour * ROW.toPx() + (ROW - THREAD).toPx() / 2),
    size = Size(width, THREAD.toPx()),
    cornerRadius = CornerRadius(1.5.dp.toPx()))

private const val REACH_MS = 10 * 60_000L

private fun distance(session: Session, atMs: Long): Long =
    if (atMs in session.startMs..session.endMs) 0
    else minOf(abs(atMs - session.startMs), abs(atMs - session.endMs))
