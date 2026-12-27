// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import io.github.fialuxe.activitylog.Cluster

/** Calendar's hues, stepped so that they stay apart for colour-blind eyes. */
class Inks(val thread: Color, val attention: Color, private val clusters: Map<Cluster, Color>) {
    fun of(cluster: Cluster) = clusters.getValue(cluster)
}

private val LightInks = Inks(
    thread = Color(0xFFE9ECF1), attention = Color(0xFFA33A00),
    clusters = mapOf(
        Cluster.BROWSING to Color(0xFF4A80F0), Cluster.WORK to Color(0xFF0A7340),
        Cluster.MUSE to Color(0xFF8620A8), Cluster.PERSONAL to Color(0xFFF26C78),
        Cluster.ECONOMY to Color(0xFFD6A000), Cluster.OTHER to Color(0xFF7A828E)))

private val DarkInks = Inks(
    thread = Color(0xFF1B1F26), attention = Color(0xFFFFB38A),
    clusters = mapOf(
        Cluster.BROWSING to Color(0xFF6A8FFA), Cluster.WORK to Color(0xFF178A50),
        Cluster.MUSE to Color(0xFF9A38C4), Cluster.PERSONAL to Color(0xFFEF6E7B),
        Cluster.ECONOMY to Color(0xFFB88C10), Cluster.OTHER to Color(0xFF7C8591)))

val LocalInks = staticCompositionLocalOf { LightInks }

@Composable
fun ActivityLogTheme(dark: Boolean = isSystemInDarkTheme(), content: @Composable () -> Unit) {
    val colors = if (dark) {
        // Black pixels are switched off on an OLED screen.
        darkColorScheme(
            primary = Color(0xFFE8EBF0), onPrimary = Color(0xFF101317),
            background = Color.Black, onBackground = Color(0xFFE8EBF0),
            surface = Color.Black, onSurface = Color(0xFFE8EBF0),
            onSurfaceVariant = Color(0xFF9AA3B0), surfaceContainer = Color(0xFF14171C),
            outline = Color(0xFF4A515C), outlineVariant = Color(0xFF23272E))
    } else {
        lightColorScheme(
            primary = Color(0xFF15181D), onPrimary = Color.White,
            background = Color.White, onBackground = Color(0xFF15181D),
            surface = Color.White, onSurface = Color(0xFF15181D),
            onSurfaceVariant = Color(0xFF5B6470), surfaceContainer = Color(0xFFF3F5F8),
            outline = Color(0xFFA9B1BC), outlineVariant = Color(0xFFE1E5EA))
    }
    CompositionLocalProvider(LocalInks provides if (dark) DarkInks else LightInks) {
        MaterialTheme(colorScheme = colors) {
            CompositionLocalProvider(LocalContentColor provides colors.onBackground, content = content)
        }
    }
}
