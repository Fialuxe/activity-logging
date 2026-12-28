// Copyright 2026 Fialuxe
// SPDX-License-Identifier: Apache-2.0

package io.github.fialuxe.activitylog

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import org.json.JSONArray
import org.json.JSONObject

/** The server answered, but not with success. */
class ServerException(val status: Int) : IOException("HTTP $status")

data class ServerStatus(val silentDevices: List<String>, val calendarEnabled: Boolean)

/** The Worker takes 40 at a time (MAX_CALENDARS_PER_READ in worker/index.js). */
private const val CALENDARS_PER_READ = 40

/** The Worker, seen with this phone's write token. */
class Server(private val endpoint: String, private val device: String, private val token: String) {

    fun ingest(records: List<JSONObject>) {
        post("/ingest", JSONObject().put("records", JSONArray(records)))
    }

    fun heartbeat() {
        post("/heartbeat", JSONObject())
    }

    fun status(): ServerStatus {
        val json = call("/status?device=" + URLEncoder.encode(device, "UTF-8"), null)
        val silent = json.optJSONArray("silent_devices") ?: JSONArray()
        return ServerStatus(
            silentDevices = List(silent.length()) { silent.getString(it) },
            calendarEnabled = json.optJSONObject("calendar")?.optBoolean("enabled") ?: false)
    }

    /** Google Calendar itself. Null for a calendar the server's account may not read. */
    fun calendars(ids: Collection<String>, startMs: Long, endMs: Long): Map<String, List<CalendarEntry>?> =
        ids.chunked(CALENDARS_PER_READ).flatMap { someCalendars(it, startMs, endMs).toList() }.toMap()

    private fun someCalendars(ids: List<String>, startMs: Long, endMs: Long): Map<String, List<CalendarEntry>?> {
        val json = post("/calendar", JSONObject().put("ids", JSONArray(ids)).put("from", startMs).put("to", endMs))
        return json.getJSONArray("calendars").objects().associate { calendar ->
            calendar.getString("id") to calendar.optJSONArray("events")?.objects()?.map {
                CalendarEntry(
                    it.getString("title").ifBlank { "予定" }, it.getLong("start_ms"), it.getLong("end_ms"),
                    it.getBoolean("all_day"), it.getString("description"))
            }
        }
    }

    /** Where the owner picks the document and allows it, and the name of that question. */
    fun docQuestion(port: Int, challenge: String): Pair<String, String> =
        post("/doc/connect", JSONObject().put("port", port).put("challenge", challenge)).let { it.getString("url") to it.getString("state") }

    fun docGrant(picked: Picked, verifier: String): String = post("/doc/grant", JSONObject()
        .put("state", picked.state).put("code", picked.code).put("file", picked.file).put("verifier", verifier)).getString("grant")

    fun docKey(grant: String): DocKey = post("/doc/token", JSONObject().put("grant", grant)).let {
        DocKey(it.getString("file"), it.getString("token"), System.currentTimeMillis() + it.getLong("expires_in") * 1000)
    }

    private fun JSONArray.objects() = List(length()) { getJSONObject(it) }

    private fun post(path: String, body: JSONObject) =
        call(path, body.put("device", device).put("sent_at", System.currentTimeMillis()))

    private fun call(path: String, body: JSONObject?) = request(endpoint + path, token, body)
}

/** Opens one document until [untilMs]. */
data class DocKey(val file: String, val token: String, val untilMs: Long)

/** The document at Google. Its text goes between Google and this phone only. */
class GoogleDocs(private val key: DocKey) {
    fun read(): Doc = Doc.of(request(
        "$api/v1/documents/${key.file}?includeTabsContent=true&suggestionsViewMode=SUGGESTIONS_INLINE" +
            "&commentsViewMode=COMMENTS_VIEW_MODE_DEFAULT_FOR_CURRENT_ACCESS&fields=" + URLEncoder.encode(Doc.FIELDS, "UTF-8"),
        key.token, null))

    /** Refused with 400 if anybody typed since [doc] was read. */
    fun write(doc: Doc, requests: List<JSONObject>) {
        request("$api/v1/documents/${key.file}:batchUpdate", key.token, JSONObject()
            .put("requests", JSONArray(requests)).put("writeControl", JSONObject().put("requiredRevisionId", doc.revision)))
    }

    companion object {
        /** Changed only by tests. */
        internal var api = "https://docs.googleapis.com"
    }
}

private fun request(url: String, token: String, body: JSONObject?): JSONObject {
    val connection = URL(url).openConnection() as HttpURLConnection
    connection.connectTimeout = 15_000
    connection.readTimeout = 30_000
    connection.instanceFollowRedirects = false // The token goes to one host only.
    connection.setRequestProperty("Authorization", "Bearer $token")
    if (body != null) {
        val bytes = body.toString().toByteArray()
        connection.doOutput = true
        connection.setRequestProperty("Content-Type", "application/json")
        connection.setFixedLengthStreamingMode(bytes.size)
        connection.outputStream.use { it.write(bytes) }
    }
    val status = connection.responseCode
    if (status != 200) {
        connection.errorStream?.close()
        throw ServerException(status)
    }
    // Reading to the end lets the next request reuse this connection.
    return JSONObject(connection.inputStream.bufferedReader().use { it.readText() })
}

private const val SOURCE = "screentime-bridge" // The Worker's name for the phone collector.

fun PhoneEvent.toRecord(device: String, app: AppInfo?): JSONObject = JSONObject()
    .put("source", SOURCE)
    .put("kind", "event")
    .put("start_ms", atMs)
    .put("end_ms", atMs)
    .putOpt("app", app?.label)
    .putOpt("title", packageName)
    .put("idempotency_key", "$device:$atMs:${type.wireName}:${packageName.orEmpty()}")
    .put("meta", JSONObject()
        .put("event_type", type.wireName)
        .putOpt("package", packageName)
        // Only an opening app carries it; the Worker reads it there.
        .putOpt("genre", app?.genre?.takeIf { type == EventType.RESUMED }))

fun Play.toRecord(device: String, app: AppInfo): JSONObject = JSONObject()
    .put("source", SOURCE)
    .put("kind", "foreground")
    .put("start_ms", startMs)
    .put("end_ms", endMs)
    .put("app", app.label)
    .put("title", title)
    .put("passive", true)
    .put("input_active", false)
    // No end time in the key: a later, longer version replaces this one.
    .put("idempotency_key", "$device:$startMs:play:$packageName")
    .put("meta", JSONObject().put("source", "media-session").put("package", packageName))

/** The place by name only. Its position stays on the phone. */
fun Move.toRecord(device: String, transport: String): JSONObject = JSONObject()
    .put("source", "place")
    .put("kind", "event")
    .put("start_ms", atMs)
    .put("end_ms", atMs)
    .put("app", "場所")
    .put("title", place.label)
    .put("idempotency_key", "$device:$atMs:place")
    .put("meta", JSONObject()
        .put("event_type", if (arrived) "place_arrive" else "place_leave")
        .put("home", place.home)
        .putOpt("transport", transport.ifEmpty { null }))

fun Note.toRecord(device: String): JSONObject = JSONObject()
    .put("source", "note")
    .put("kind", "event")
    .put("start_ms", atMs)
    .put("end_ms", atMs)
    .put("app", kind.label)
    .put("title", text.ifEmpty { "（削除）" })
    .put("idempotency_key", "$device:$id:note")
    .put("meta", JSONObject())
