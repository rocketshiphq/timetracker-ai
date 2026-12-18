package app.timetracker.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.Call
import okhttp3.Callback
import okhttp3.Credentials
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.time.Instant
import java.util.concurrent.TimeUnit

class ApiException(val kind: Kind, val status: Int = 0, message: String) : Exception(message) {
    val projectRequiredBeforeRecording: Boolean
        get() = kind == Kind.HTTP && status == 400 && super.message == "Not recorded. Choose a project and try again."
    enum class Kind { NETWORK, HTTP, UNAUTHORIZED, DECODING, NOT_CONFIGURED }

    /** Worth retrying later (offline, timeouts, 5xx, rate limit). */
    val isTransient: Boolean
        get() = when (kind) {
            Kind.NETWORK, Kind.NOT_CONFIGURED -> true
            Kind.HTTP -> status >= 500 || status == 429 || status == 408
            else -> false
        }

    val requiredFieldsMessage: String?
        get() = if (kind == Kind.HTTP && status == 400 && message?.contains("required fields", true) == true) message else null

    override val message: String
        get() = when (kind) {
            Kind.NETWORK -> "Network error: ${super.message}"
            Kind.HTTP -> "Server error $status: ${super.message}"
            Kind.UNAUTHORIZED -> "The API token was rejected. Reconnect in Settings."
            Kind.DECODING -> "Unexpected server response: ${super.message}"
            Kind.NOT_CONFIGURED -> "Not connected to a Time Tracker server."
        }
}

data class OfflineCreateReceipt(val expectedUserId: Long, val operationId: String)

/** What the app needs from the network. Implemented by [HttpApi]; faked in tests. */
interface TimeTrackerApi {
    suspend fun session(): Session
    suspend fun projects(): List<Project>
    suspend fun clients(): List<Client>
    suspend fun tags(): List<Tag>
    suspend fun favorites(): List<Favorite>
    suspend fun preferences(): JsonObject
    suspend fun savePreferences(prefs: JsonObject): JsonObject
    suspend fun currentEntry(): TimeEntry?
    suspend fun entries(from: Instant, to: Instant): List<TimeEntry>
    suspend fun createEntry(n: NewEntry, receipt: OfflineCreateReceipt? = null): TimeEntry
    suspend fun stopEntry(workspaceId: Long, id: Long, at: Instant): TimeEntry
    suspend fun updateEntry(workspaceId: Long, id: Long, patch: EntryPatch, base: JsonObject? = null): TimeEntry
    suspend fun deleteEntry(workspaceId: Long, id: Long)
    suspend fun createFavorite(workspaceId: Long, e: TimeEntry): Favorite
    suspend fun deleteFavorite(id: Long)
    suspend fun reminderStatus(): ReminderStatus

    /** Server-sent changes (incl. deletions); completes when the server ends the stream. */
    fun streamEntries(sinceEpoch: Long): Flow<List<TimeEntry>>
}

suspend fun Call.await(): Response = suspendCancellableCoroutine { cont ->
    enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) { if (cont.isActive) cont.resumeWith(Result.failure(e)) }
        override fun onResponse(call: Call, response: Response) { cont.resumeWith(Result.success(response)) }
    })
    cont.invokeOnCancellation { cancel() }
}

/** Toggl v9 compatible client plus the `/tt/v1` extensions (docs/API.md). */
class HttpApi(
    baseUrl: String,
    private val token: String,
    private val http: OkHttpClient = defaultClient(),
) : TimeTrackerApi {
    private val base = baseUrl.trimEnd('/')
    private val json = TTJson

    companion object {
        const val CREATED_WITH = "Time Tracker for Android"
        private val JSON_TYPE = "application/json".toMediaType()

        fun defaultClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .build()

        fun basicAuth(token: String): String = Credentials.basic(token, "api_token")
    }

    private fun request(method: String, path: String, query: List<Pair<String, String>> = emptyList(), body: JsonElement? = null): Request {
        val url = try {
            (base + path).toHttpUrl().newBuilder().apply { query.forEach { addQueryParameter(it.first, it.second) } }.build()
        } catch (e: IllegalArgumentException) {
            throw ApiException(ApiException.Kind.NOT_CONFIGURED, message = "bad URL")
        }
        val rb = if (body != null) body.toString().toRequestBody(JSON_TYPE)
        else if (method == "POST" || method == "PUT" || method == "PATCH") "".toRequestBody(null) else null
        return Request.Builder().url(url)
            .header("Authorization", basicAuth(token))
            .header("Accept", "application/json")
            .method(method, rb)
            .build()
    }

    private suspend fun perform(req: Request): String = withContext(Dispatchers.IO) {
        val resp = try {
            http.newCall(req).await()
        } catch (e: IOException) {
            throw ApiException(ApiException.Kind.NETWORK, message = e.message ?: e.javaClass.simpleName)
        }
        resp.use {
            val text = try { it.body?.string().orEmpty() } catch (e: IOException) {
                throw ApiException(ApiException.Kind.NETWORK, message = e.message ?: "read failed")
            }
            if (it.isSuccessful) return@withContext text
            var msg = text
            runCatching { (json.parseToJsonElement(text) as? JsonPrimitive)?.content }.getOrNull()?.let { s -> msg = s }
            if (it.code == 401 || (it.code == 403 && msg.contains("incorrect username", true))) {
                throw ApiException(ApiException.Kind.UNAUTHORIZED, it.code, msg)
            }
            throw ApiException(ApiException.Kind.HTTP, it.code, msg)
        }
    }

    private inline fun <reified T> decode(text: String): T = try {
        json.decodeFromString<T>(text)
    } catch (e: Exception) {
        throw ApiException(ApiException.Kind.DECODING, message = e.message ?: "decode failed")
    }

    override suspend fun session(): Session = decode(perform(request("GET", "/tt/v1/session")))
    override suspend fun projects(): List<Project> =
        decode<List<Project>>(perform(request("GET", "/api/v9/me/projects"))).filter { it.active != false }
    override suspend fun clients(): List<Client> = decode(perform(request("GET", "/api/v9/me/clients")))
    override suspend fun tags(): List<Tag> = decode(perform(request("GET", "/api/v9/me/tags")))
    override suspend fun favorites(): List<Favorite> = decode(perform(request("GET", "/api/v9/me/favorites")))

    override suspend fun preferences(): JsonObject {
        val t = perform(request("GET", "/api/v9/me/preferences"))
        return runCatching { json.parseToJsonElement(t) as? JsonObject }.getOrNull() ?: JsonObject(emptyMap())
    }

    override suspend fun savePreferences(prefs: JsonObject): JsonObject {
        val t = perform(request("POST", "/api/v9/me/preferences", body = prefs))
        return runCatching { json.parseToJsonElement(t) as? JsonObject }.getOrNull() ?: prefs
    }

    override suspend fun currentEntry(): TimeEntry? {
        val t = perform(request("GET", "/api/v9/me/time_entries/current")).trim()
        if (t.isEmpty() || t == "null") return null
        return decode(t)
    }

    override suspend fun entries(from: Instant, to: Instant): List<TimeEntry> = decode(
        perform(request("GET", "/api/v9/me/time_entries", listOf("start_date" to TTDate.format(from), "end_date" to TTDate.format(to)))),
    )

    override suspend fun createEntry(n: NewEntry, receipt: OfflineCreateReceipt?): TimeEntry {
        val body = buildJsonObject {
            put("workspace_id", n.workspaceId)
            put("description", n.description)
            put("billable", n.billable)
            put("start", TTDate.format(n.start))
            put("created_with", CREATED_WITH)
            if (n.stop != null) {
                put("stop", TTDate.format(n.stop))
                put("duration", n.stop.epochSecond - n.start.epochSecond)
            } else put("duration", -1)
            n.projectId?.let { put("project_id", it) }
            n.taskId?.let { put("task_id", it) }
            if (n.tagIds.isNotEmpty()) put("tag_ids", JsonArray(n.tagIds.map { JsonPrimitive(it) }))
        }
        val workspacePath = "/api/v9/workspaces/${n.workspaceId}"
        if (receipt == null) return decode(perform(request("POST", "$workspacePath/time_entries", body = body)))
        val query = listOf(
            "expected_user_id" to receipt.expectedUserId.toString(),
            "operation" to "create",
            "offline_id" to receipt.operationId,
        )
        return try {
            decode(perform(request("POST", "$workspacePath/offline-replay/v1", query, body)))
        } catch (error: ApiException) {
            if (error.status == 404 || error.status == 405) {
                throw ApiException(ApiException.Kind.HTTP, error.status, "Time is saved on this device. The server must support offline sync before it can be sent.")
            }
            throw error
        }
    }

    override suspend fun stopEntry(workspaceId: Long, id: Long, at: Instant): TimeEntry =
        updateEntry(workspaceId, id, EntryPatch(stop = at))

    override suspend fun updateEntry(workspaceId: Long, id: Long, patch: EntryPatch, base: JsonObject?): TimeEntry {
        val body = buildJsonObject {
            patch.description?.let { put("description", it) }
            if (patch.clearProject) put("project_id", JsonNull) else patch.projectId?.let { put("project_id", it) }
            patch.tagIds?.let { put("tag_ids", JsonArray(it.map { v -> JsonPrimitive(v) })) }
            patch.billable?.let { put("billable", it) }
            patch.start?.let { put("start", TTDate.format(it)) }
            patch.stop?.let { put("stop", TTDate.format(it)) }
            put("workspace_id", workspaceId)
            if (base != null && base.isNotEmpty()) put("_base", base)
        }
        return decode(perform(request("PUT", "/api/v9/workspaces/$workspaceId/time_entries/$id", body = body)))
    }

    override suspend fun deleteEntry(workspaceId: Long, id: Long) {
        perform(request("DELETE", "/api/v9/workspaces/$workspaceId/time_entries/$id"))
    }

    override suspend fun createFavorite(workspaceId: Long, e: TimeEntry): Favorite {
        val body = buildJsonObject {
            put("workspace_id", workspaceId)
            put("description", e.description)
            put("billable", e.billable)
            e.projectId?.let { put("project_id", it) }
            put("tag_ids", JsonArray(e.tagIds.map { JsonPrimitive(it) }))
        }
        return decode(perform(request("POST", "/api/v9/me/favorites", body = body)))
    }

    override suspend fun deleteFavorite(id: Long) {
        perform(request("DELETE", "/api/v9/me/favorites/$id"))
    }

    override suspend fun reminderStatus(): ReminderStatus = decode(perform(request("GET", "/tt/v1/reminders/status")))

    override fun streamEntries(sinceEpoch: Long): Flow<List<TimeEntry>> = callbackFlow {
        val streamClient = http.newBuilder().readTimeout(0, TimeUnit.MILLISECONDS).build()
        val call = streamClient.newCall(
            request("GET", "/tt/v1/stream", listOf("since" to sinceEpoch.toString()))
                .newBuilder().header("Accept", "text/event-stream").build(),
        )
        val reader = launch(Dispatchers.IO) {
            try {
                call.execute().use { resp ->
                    if (!resp.isSuccessful) {
                        val k = if (resp.code == 401 || resp.code == 403) ApiException.Kind.UNAUTHORIZED else ApiException.Kind.HTTP
                        throw ApiException(k, resp.code, "stream")
                    }
                    val src = resp.body!!.source()
                    val parser = SSEParser()
                    while (isActive) {
                        val line = src.readUtf8Line() ?: break
                        val ev = parser.feed(line.trimEnd('\r')) ?: continue
                        if (ev.name == "time_entries") {
                            runCatching { json.decodeFromString(ListSerializer(TimeEntry.serializer()), ev.data) }
                                .getOrNull()?.let { trySend(it) }
                        }
                    }
                }
                close()
            } catch (e: ApiException) {
                close(e)
            } catch (e: IOException) {
                if (call.isCanceled()) close() else close(ApiException(ApiException.Kind.NETWORK, message = e.message ?: "stream"))
            }
        }
        awaitClose { call.cancel(); reader.cancel() }
    }
}
