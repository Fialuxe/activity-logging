// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isFocused
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import io.github.fialuxe.activitylog.ui.ActivityLogTheme
import io.github.fialuxe.activitylog.ui.DiaryActions
import io.github.fialuxe.activitylog.ui.DiaryScreen
import io.github.fialuxe.activitylog.ui.DiaryState
import java.time.LocalDate
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Writing on the page with nothing but the keyboard. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], qualifiers = "ja-w411dp-h1080dp")
class WritingTest {
    @get:Rule val compose = createComposeRule()
    private val date = LocalDate.of(2026, 12, 18)
    private val start = date.atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli()
    private fun at(hhmm: Int) = start + (hhmm / 100 * 60 + hhmm % 100) * 60_000L
    private var traces = Traces(calendar = listOf(
        CalendarEntry("読書会", at(1600), at(1700)), CalendarEntry("掃除", at(1800), at(1900))))
    private var diary by mutableStateOf(read())
    private fun read() = diaryOf(date, start, start + 86_400_000L, traces)

    private val actions = DiaryActions(
        onWrite = { line, atMs, text ->
            traces = if (line.note == null) traces.copy(edits = traces.edits + (line.key to Edit(atMs, text))) else
                traces.copy(notes = (traces.notes.filter { it.id != line.note.id } + line.note.copy(atMs = atMs, text = text))
                    .filter { it.text.isNotEmpty() })
            diary = read()
        },
        onWords = { kind, text ->
            traces = traces.copy(notes = traces.notes + Note(1, at(2300), kind, text))
            diary = read()
        })

    private fun open() = compose.setContent {
        ActivityLogTheme(false) { DiaryScreen(DiaryState(date, date.plusDays(1), diary), actions) }
    }
    private fun copy() = compose.onNodeWithText("日報をコピー").performScrollTo().performClick()
    private fun lines() = diary.lines.map { (if (it.timed) hhmm(it.atMs) + " " else "") + it.text }

    @Test fun correctingTheTextAndTheTimeInPlace() {
        open()
        compose.onNodeWithText("読書会").performTextReplacement("読書会は延期")
        compose.onNodeWithText("1800").performTextReplacement("1530")
        copy()
        compose.waitForIdle()
        assertEquals(listOf("1530 掃除", "1600 読書会は延期"), lines())
    }

    @Test fun returnStartsANewLineBelow() {
        open()
        compose.onNodeWithText("読書会").performClick()
        compose.onNodeWithText("読書会").performTextInput("\n")
        compose.waitForIdle()
        compose.onNode(isFocused() and hasSetTextAction()).performTextInput("1610 短編を1つ")
        copy()
        compose.waitForIdle()
        assertEquals(listOf("1600 読書会", "1610 短編を1つ", "1800 掃除"), lines())
    }

    @Test fun anEmptiedLineIsGone() {
        open()
        compose.onNodeWithText("掃除").performTextClearance()
        copy()
        compose.waitForIdle()
        assertEquals(listOf("1600 読書会"), lines())
    }

    @Test fun writingAtTheEndAndBelowTheDay() {
        open()
        compose.onNodeWithText("＋ 書き足す").performClick()
        compose.waitForIdle()
        compose.onNode(isFocused() and hasSetTextAction()).performTextInput("よく寝た")
        compose.onNodeWithContentDescription("質問など").performScrollTo().performTextInput("なぜ？\nどうする？")
        copy()
        compose.waitForIdle()
        assertEquals(listOf("1600 読書会", "1800 掃除", "よく寝た"), lines())
        assertEquals("なぜ？\nどうする？", diary.questions.single().text)
        compose.onNode(hasText("よく寝た") and hasSetTextAction()).assertExists()
    }
}
