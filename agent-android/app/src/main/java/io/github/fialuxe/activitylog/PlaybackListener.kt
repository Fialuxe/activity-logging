// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.content.ComponentName
import android.media.MediaMetadata
import android.media.session.MediaController
import android.media.session.MediaSession
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.service.notification.NotificationListenerService

/**
 * Notes which title plays, when the player says so. It never polls, and
 * the manifest turns every notification type off, so the system wakes it
 * for media sessions only.
 */
class PlaybackListener : NotificationListenerService() {
    private class Watch(val controller: MediaController, val callback: MediaController.Callback)

    private val watches = HashMap<MediaSession.Token, Watch>()
    private val sessions by lazy { getSystemService(MediaSessionManager::class.java) }
    private val plays by lazy { PlayStore.get(this) }
    private val onSessions =
        MediaSessionManager.OnActiveSessionsChangedListener { follow(it.orEmpty()) }

    override fun onListenerConnected() {
        val self = ComponentName(this, PlaybackListener::class.java)
        sessions.removeOnActiveSessionsChangedListener(onSessions)
        sessions.addOnActiveSessionsChangedListener(onSessions, self)
        // Still open means this process was killed. Nobody saw what played
        // since, not even when the same title is playing now.
        if (watches.isEmpty()) plays.closeAll()
        follow(sessions.getActiveSessions(self))
        live = this
    }

    override fun onListenerDisconnected() = stop()

    override fun onDestroy() {
        stop()
        super.onDestroy()
    }

    private fun stop() {
        live = null
        sessions.removeOnActiveSessionsChangedListener(onSessions)
        val now = System.currentTimeMillis()
        watches.values.forEach {
            it.controller.unregisterCallback(it.callback)
            plays.update(it.controller.packageName, null, false, now)
        }
        watches.clear()
    }

    private fun follow(controllers: List<MediaController>) {
        val current = controllers.associateBy { it.sessionToken }
        for (token in watches.keys - current.keys) end(token)
        for ((token, controller) in current) {
            if (token in watches) continue
            val callback = object : MediaController.Callback() {
                override fun onPlaybackStateChanged(state: PlaybackState?) = note(controller)
                override fun onMetadataChanged(metadata: MediaMetadata?) = note(controller)
                override fun onSessionDestroyed() = end(token)
            }
            controller.registerCallback(callback)
            watches[token] = Watch(controller, callback)
            note(controller)
        }
    }

    private fun end(token: MediaSession.Token) {
        val watch = watches.remove(token) ?: return
        watch.controller.unregisterCallback(watch.callback)
        val name = watch.controller.packageName
        // Another session of the same app may still be playing.
        if (name !in playing()) plays.update(name, null, false, System.currentTimeMillis())
    }

    private fun note(controller: MediaController) {
        val title = controller.metadata?.run {
            getString(MediaMetadata.METADATA_KEY_TITLE)
                ?: getString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE)
        }?.trim()?.ifEmpty { null }
        if (!controller.isPlaying() && controller.packageName in playing()) return
        plays.update(controller.packageName, title, controller.isPlaying(), System.currentTimeMillis())
    }

    private fun playing(): Set<String> = watches.values
        .filter { it.controller.isPlaying() }.mapTo(HashSet()) { it.controller.packageName }

    private fun MediaController.isPlaying() = playbackState?.state == PlaybackState.STATE_PLAYING

    companion object {
        @Volatile private var live: PlaybackListener? = null

        /** Brings open plays up to date just before they are sent. */
        fun refresh(nowMs: Long) {
            val listener = live ?: return
            listener.mainExecutor.execute {
                if (live === listener) listener.plays.touchOpen(listener.playing(), nowMs)
            }
        }
    }
}
