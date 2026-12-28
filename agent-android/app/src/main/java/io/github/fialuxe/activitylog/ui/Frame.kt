// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.time.LocalDate

enum class Tab(val label: String) { DIARY("日報"), PHONE("スマホ"), DOC("Docs") }

/** The ways of looking at a day. */
@Composable
fun Frame(tab: Tab, onTab: (Tab) -> Unit, onSettings: () -> Unit, content: @Composable () -> Unit) {
    val colors = MaterialTheme.colorScheme
    Column(Modifier.fillMaxSize().background(colors.background).safeDrawingPadding()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            for (option in Tab.entries) {
                val chosen = option == tab
                Box(
                    Modifier.heightIn(min = 48.dp).clickable(role = Role.Tab) { onTab(option) }
                        .padding(horizontal = 12.dp).semantics { selected = chosen },
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        option.label, fontSize = 20.sp, fontWeight = if (chosen) FontWeight.Bold else FontWeight.Normal,
                        color = if (chosen) colors.onSurface else colors.onSurfaceVariant)
                }
            }
            Spacer(Modifier.weight(1f))
            TextButton(onSettings) { Text("設定", color = colors.onSurfaceVariant) }
        }
        content()
    }
}

@Composable
internal fun DateBar(date: LocalDate, today: LocalDate, daysBack: Long, onDate: (LocalDate) -> Unit) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Step("‹", "前の日", date > today.minusDays(daysBack), Modifier.offset(x = (-16).dp)) { onDate(date.minusDays(1)) }
        Text(if (date == today) "今日" else dateLabel(date), Modifier.offset(x = (-12).dp), fontSize = 16.sp)
        Step("›", "次の日", date < today, Modifier.offset(x = (-8).dp)) { onDate(date.plusDays(1)) }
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
