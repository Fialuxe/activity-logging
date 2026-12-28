// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Notification
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.IBinder
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import kotlin.concurrent.thread

/** What Google told the browser: [code] stands for the permission to open [file]. */
data class Picked(val state: String, val code: String, val file: String)

/**
 * Where Google sends the browser back to after a document was picked: a
 * port only this phone can reach, open for one answer.
 */
class DocDoor(private val onAnswer: (Picked?) -> Unit) {
    private val socket = ServerSocket(0, 5, InetAddress.getByName("127.0.0.1"))
    val port get() = socket.localPort
    /** Which question an answer has to be to. Anything else is turned away. */
    @Volatile var state = ""

    init {
        thread(name = "doc-door", isDaemon = true) {
            try {
                while (true) if (socket.accept().use(::answer)) break
            } catch (_: IOException) {
                // Closed.
            }
            close()
        }
    }

    fun close() = socket.close()

    /** Whether this was the answer waited for. */
    private fun answer(browser: Socket): Boolean = try {
        browser.soTimeout = 5_000
        val reader = browser.getInputStream().bufferedReader()
        val target = reader.readLine().orEmpty().split(' ').getOrElse(1) { "" }
        while (!reader.readLine().isNullOrEmpty()) Unit // The browser expects its whole request to be read.
        val link = Uri.parse("http://127.0.0.1$target")
        val ours = link.path == "/doc" && state.isNotEmpty() && link.getQueryParameter("state") == state
        val code = link.getQueryParameter("code").orEmpty()
        val file = link.getQueryParameter("picked_file_ids").orEmpty().substringBefore(',')
        val picked = if (ours && code.isNotEmpty() && file.isNotEmpty()) Picked(state, code, file) else null
        if (ours) onAnswer(picked)
        val page = page(if (picked != null) "選んだドキュメントを受け取りました。" else "ドキュメントは選ばれませんでした。").toByteArray()
        browser.getOutputStream().run {
            write(("HTTP/1.1 ${if (ours) "200 OK" else "404 Not Found"}\r\nContent-Type: text/html; charset=utf-8\r\n" +
                "Content-Length: ${if (ours) page.size else 0}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n" +
                "Connection: close\r\n\r\n").toByteArray())
            if (ours) write(page)
            flush()
        }
        ours
    } catch (_: IOException) {
        false // Hung up, or never spoke.
    }

    private fun page(text: String) = """<!doctype html><html lang="ja"><meta name="viewport" content="width=device-width">
        <meta http-equiv="refresh" content="0;url=$RETURN"><title>活動ログ</title><style>body{font:17px/1.7 sans-serif;margin:20vh auto 0;
        max-width:20em;padding:0 20px;color-scheme:light dark}a{display:block;margin-top:24px;padding:14px;text-align:center;
        border-radius:24px;background:#14181d;color:#fff;text-decoration:none}</style><p>$text</p><a href="$RETURN">アプリに戻る</a>"""

    private companion object {
        const val RETURN = "io.github.fialuxe.activitylog:/doc"
    }
}

/** Keeps the app awake while the owner is in the browser; Android would freeze it, and the door with it. */
class DocDoorService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        getSystemService(NotificationManager::class.java)
            .createNotificationChannel(NotificationChannel(CHANNEL, "ドキュメントの選択", NotificationManager.IMPORTANCE_LOW))
        val note = Notification.Builder(this, CHANNEL).setSmallIcon(R.drawable.ic_note)
            .setContentTitle("ドキュメントを選んでいます").setContentText("アプリに戻ると消えます。").build()
        if (Build.VERSION.SDK_INT >= 34) startForeground(1, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE) else startForeground(1, note)
        return START_NOT_STICKY
    }

    companion object {
        private const val CHANNEL = "doc"
        fun start(context: Context) = context.startForegroundService(Intent(context, DocDoorService::class.java))
        fun stop(context: Context) = context.stopService(Intent(context, DocDoorService::class.java))
    }
}
