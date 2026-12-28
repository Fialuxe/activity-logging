// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog.ui

import android.graphics.Bitmap
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.fialuxe.activitylog.AppTotal
import io.github.fialuxe.activitylog.doingIn

data class AppsState(
    /** Used in the last days, longest first. Null while they are counted. */
    val apps: List<AppTotal>?,
    val named: Set<String>,
    /** How the day now puts it. */
    val example: String? = null,
)

/** Which apps the diary may call by name. */
@Composable
fun AppsScreen(
    state: AppsState, onName: (app: String, named: Boolean) -> Unit, onBack: () -> Unit, icon: suspend (String) -> Bitmap? = { null },
) {
    val quiet = MaterialTheme.colorScheme.onSurfaceVariant
    Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).safeDrawingPadding()) {
        Column(Modifier.padding(horizontal = 20.dp)) {
            TextButton(onBack, Modifier.padding(top = 4.dp).offset(x = (-12).dp)) { Text("‹ 戻る") }
            Text("名前を見せるアプリ", Modifier.padding(top = 4.dp, bottom = 8.dp), fontSize = 22.sp, fontWeight = FontWeight.Bold)
            // Stays in sight, so that each switch shows what it does.
            Column(
                Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(MaterialTheme.colorScheme.surfaceContainer)
                    .padding(horizontal = 14.dp, vertical = 12.dp),
            ) {
                Text("日報にはこう出ます", fontSize = 12.sp, color = quiet)
                Text(state.example ?: "この日はスマホを使った記録がありません。", fontSize = 16.sp, lineHeight = 25.sp)
            }
        }
        val longest = state.apps?.firstOrNull()?.durationMs ?: 1
        LazyColumn(Modifier.weight(1f).padding(horizontal = 20.dp, vertical = 8.dp)) {
            if (state.apps == null) item { Text("数えています", Modifier.padding(top = 16.dp), color = quiet) }
            items(state.apps.orEmpty(), key = { it.app }) { app ->
                App(app, longest, app.app in state.named, icon) { onName(app.app, it) }
            }
        }
    }
}

@Composable
private fun App(app: AppTotal, longest: Long, named: Boolean, icon: suspend (String) -> Bitmap?, onName: (Boolean) -> Unit) {
    val colors = MaterialTheme.colorScheme
    val image by produceState<Bitmap?>(null, app.app) { value = icon(app.app) }
    Row(
        Modifier.fillMaxWidth().heightIn(min = 68.dp).toggleable(named, role = Role.Switch, onValueChange = onName).padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(40.dp).clip(RoundedCornerShape(10.dp)).background(LocalInks.current.thread)) {
            image?.let { Image(it.asImageBitmap(), null, Modifier.fillMaxSize()) }
        }
        Column(Modifier.weight(1f).padding(horizontal = 14.dp)) {
            Text(app.app, fontSize = 16.sp, lineHeight = 22.sp, maxLines = 1)
            Box(
                Modifier.padding(vertical = 4.dp).fillMaxWidth((app.durationMs.toFloat() / longest).coerceIn(0.01f, 1f)).height(4.dp)
                    .clip(RoundedCornerShape(2.dp)).background(if (named) colors.onSurface else colors.outline))
            Text(
                "7日で${duration(app.durationMs)}・" + when {
                    named -> "名前を見せる"
                    else -> doingIn(app.app)?.let { "「$it」と書く" } ?: "合計にだけ入れる"
                },
                fontSize = 13.sp, color = colors.onSurfaceVariant)
        }
        Switch(named, onCheckedChange = null)
    }
}
