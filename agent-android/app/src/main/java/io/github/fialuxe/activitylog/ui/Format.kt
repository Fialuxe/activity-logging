// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog.ui

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

private val CLOCK = DateTimeFormatter.ofPattern("H:mm")
private val DATE = DateTimeFormatter.ofPattern("M月d日（E）", Locale.JAPANESE)

fun clock(ms: Long, zone: ZoneId = ZoneId.systemDefault()): String =
    CLOCK.format(Instant.ofEpochMilli(ms).atZone(zone))

fun dateLabel(date: LocalDate): String = DATE.format(date)

/** "4時間12分", "9分", "40秒". */
fun duration(ms: Long): String {
    val minutes = ms / 60_000
    return when {
        ms < 60_000 -> "${ms / 1_000}秒"
        minutes < 60 -> "${minutes}分"
        minutes % 60 == 0L -> "${minutes / 60}時間"
        else -> "${minutes / 60}時間${minutes % 60}分"
    }
}

fun ago(ms: Long, nowMs: Long): String {
    val minutes = (nowMs - ms).coerceAtLeast(0) / 60_000
    return when {
        minutes < 1 -> "たった今"
        minutes < 60 -> "${minutes}分前"
        minutes < 48 * 60 -> "${minutes / 60}時間前"
        else -> "${minutes / (24 * 60)}日前"
    }
}
