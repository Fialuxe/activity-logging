// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.fialuxe.activitylog.DeviceCalendar

/** One more thing the diary can fill in by itself. */
data class Extra(val name: String, val why: String, val allowed: Boolean, val onAllow: () -> Unit)

data class CalendarChoice(
    val calendar: DeviceCalendar, val used: Boolean, val records: Boolean = false,
    /** False once neither Google nor this phone gives its events. */
    val readable: Boolean = true,
)

data class SettingsState(
    val usageAllowed: Boolean,
    val titlesAllowed: Boolean,
    val extras: List<Extra>,
    val calendars: List<CalendarChoice>,
    /** Null until a home is set. */
    val home: String?,
    val endpoint: String,
    val device: String,
    val hasToken: Boolean,
    val namedApps: Set<String> = emptySet(),
    val docConnected: Boolean = false,
    val checking: Boolean = false,
    /** Result of the last save: what happened, and whether it worked. */
    val result: Pair<String, Boolean>? = null,
)

@Composable
fun SettingsScreen(
    state: SettingsState,
    onUsage: () -> Unit,
    onTitles: () -> Unit,
    onAppInfo: () -> Unit,
    onCalendar: (DeviceCalendar, Boolean) -> Unit,
    onHome: () -> Unit,
    onApps: () -> Unit,
    onDoc: () -> Unit,
    onSave: (endpoint: String, device: String, token: String) -> Unit,
    onBack: () -> Unit,
) {
    var endpoint by rememberSaveable { mutableStateOf(state.endpoint) }
    var device by rememberSaveable { mutableStateOf(state.device) }
    var token by rememberSaveable { mutableStateOf("") }
    val quiet = MaterialTheme.colorScheme.onSurfaceVariant
    Column(
        Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.background)
            .verticalScroll(rememberScrollState())
            .safeDrawingPadding()
            .padding(horizontal = 20.dp),
    ) {
        TextButton(onBack, Modifier.padding(top = 4.dp).offset(x = (-12).dp)) { Text("‹ 戻る") }
        Heading("記録")
        Permission("使ったアプリと時間", "記録に必要です。", state.usageAllowed, onUsage)
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        Permission(
            "再生中のタイトル", "動画や音楽の題名を残します。許可の名前は「通知へのアクセス」ですが、通知は受け取りません。",
            state.titlesAllowed, onTitles)
        if (!state.usageAllowed || !state.titlesAllowed) {
            Text(
                "スイッチが押せないときは、アプリ情報を開き、右上のメニューから「制限付き設定を許可」を選んでください。",
                Modifier.padding(top = 4.dp), fontSize = 13.sp, lineHeight = 19.sp, color = quiet)
            TextButton(onAppInfo, Modifier.offset(x = (-12).dp)) { Text("アプリ情報を開く") }
        }

        Heading("日報に足すもの")
        state.extras.forEachIndexed { index, extra ->
            if (index > 0) HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            Permission(extra.name, extra.why, extra.allowed, extra.onAllow)
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        Row(Modifier.fillMaxWidth().padding(vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text("家", fontSize = 16.sp)
                Text(
                    state.home ?: "家にいるときに押してください。外出と帰宅の基準になります。",
                    fontSize = 13.sp, lineHeight = 19.sp, color = quiet)
            }
            TextButton(onHome, Modifier.offset(x = 12.dp)) { Text("ここを家にする") }
        }

        Heading("日報を人に見せるとき")
        Choice(
            "名前を見せるアプリ", state.namedApps.sorted().joinToString("、").ifEmpty { "なし。「調べもの」「連絡」のように書きます。" }, "選ぶ", onApps)
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        Choice(
            "日報のドキュメント", if (state.docConnected) "つながっています。" else "Google ドキュメントと行き来できます。",
            if (state.docConnected) "選び直す" else "つなぐ", onDoc)

        if (state.calendars.isNotEmpty()) {
            Heading("日報に使うカレンダー")
            Text(
                "はじめは、カレンダーアプリで表示しているものと、睡眠やPCの記録が入ったものがオンです。",
                fontSize = 13.sp, lineHeight = 19.sp, color = quiet)
            val (readable, closed) = state.calendars.partition { it.readable }
            for ((account, choices) in readable.groupBy { it.calendar.account }) {
                Text(account, Modifier.padding(top = 16.dp), fontSize = 13.sp, color = quiet)
                for (choice in choices) CalendarSwitch(choice) { onCalendar(choice.calendar, it) }
            }
            if (closed.isNotEmpty()) Closed(closed.map { it.calendar.name }.distinct())
        }

        Heading("送り先")
        OutlinedTextField(
            endpoint, { endpoint = it }, Modifier.fillMaxWidth(), singleLine = true,
            label = { Text("サーバーのURL") }, placeholder = { Text("activity-log.○○.workers.dev") },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false))
        Spacer(Modifier.height(10.dp))
        OutlinedTextField(
            device, { device = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("この端末の名前") },
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Ascii, autoCorrectEnabled = false))
        Spacer(Modifier.height(10.dp))
        OutlinedTextField(
            token, { token = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("書き込みトークン") },
            placeholder = { Text(if (state.hasToken) "保存済み（変えるときだけ入力）" else "") },
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false))
        Button(
            { onSave(endpoint, device, token) }, Modifier.fillMaxWidth().padding(top = 16.dp).height(48.dp),
            enabled = !state.checking && endpoint.isNotBlank() && device.isNotBlank() &&
                (state.hasToken || token.isNotBlank()),
        ) { Text(if (state.checking) "確かめています" else "保存してつなぐ") }
        state.result?.let { (text, ok) ->
            Text(
                if (ok) "✓ $text" else "! $text", Modifier.padding(top = 12.dp), fontSize = 14.sp,
                color = if (ok) MaterialTheme.colorScheme.onSurface else LocalInks.current.attention)
        }

        Text(
            "送信は約3時間おきです。その間このアプリは動きません。アプリの利用はAndroidが覚えていて、送るときにまとめて読みます。場所は、離れたときと着いたときだけAndroidが知らせてくれます。",
            Modifier.padding(vertical = 28.dp), fontSize = 13.sp, lineHeight = 20.sp, color = quiet)
    }
}

@Composable
private fun Heading(text: String) =
    Text(text, Modifier.padding(top = 20.dp, bottom = 10.dp), fontSize = 22.sp, fontWeight = FontWeight.Bold)

/** Nothing can be done about these here, so they take one line until asked for. */
@Composable
private fun Closed(names: List<String>) {
    var open by rememberSaveable { mutableStateOf(false) }
    TextButton({ open = !open }, Modifier.offset(x = (-12).dp)) {
        Text(if (open) "閉じる" else "読めないカレンダー（${names.size}件）")
    }
    if (open) Text(
        "サーバーにつないだGoogleアカウントのものではなく、このスマホにも予定が届いていません。\n\n${names.joinToString("\n")}",
        fontSize = 14.sp, lineHeight = 22.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

@Composable
private fun CalendarSwitch(choice: CalendarChoice, onChange: (Boolean) -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 52.dp)
            .toggleable(choice.used, role = Role.Switch, onValueChange = onChange),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f).padding(end = 12.dp)) {
            Text(choice.calendar.name, fontSize = 16.sp, lineHeight = 22.sp)
            if (choice.records) Text(
                "睡眠かPCの記録があります", fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Switch(choice.used, onCheckedChange = null)
    }
}

@Composable
private fun Permission(name: String, why: String, allowed: Boolean, onOpen: () -> Unit) =
    Choice(name, why, if (allowed) "✓ 許可済み" else "許可する", onOpen)

@Composable
private fun Choice(name: String, why: String, action: String, onOpen: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(name, fontSize = 16.sp)
            Text(why, fontSize = 13.sp, lineHeight = 19.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        TextButton(onOpen, Modifier.offset(x = 12.dp)) { Text(action) }
    }
}
