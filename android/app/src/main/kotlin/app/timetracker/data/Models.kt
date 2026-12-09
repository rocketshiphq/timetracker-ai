@file:OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)

package app.timetracker.data

import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNames
import java.net.URI
import java.net.URLDecoder
import java.time.Instant
import java.time.OffsetDateTime
import java.time.temporal.ChronoUnit

/** RFC 3339 parsing/formatting tolerant of the shapes the API returns (`Z`, `+00:00`, fractional seconds). */
object TTDate {
    fun parse(s: String): Instant? = try {
        OffsetDateTime.parse(s).toInstant()
    } catch (_: Exception) {
        try { Instant.parse(s) } catch (_: Exception) { null }
    }

    /** UTC, whole seconds: `2026-09-15T14:55:00Z`. */
    fun format(i: Instant): String = i.truncatedTo(ChronoUnit.SECONDS).toString()
}

object InstantSerializer : KSerializer<Instant> {
    override val descriptor = PrimitiveSerialDescriptor("Instant", PrimitiveKind.STRING)
    override fun deserialize(decoder: Decoder): Instant =
        TTDate.parse(decoder.decodeString()) ?: throw IllegalArgumentException("Bad date")
    override fun serialize(encoder: Encoder, value: Instant) = encoder.encodeString(TTDate.format(value))
}

val TTJson = Json {
    ignoreUnknownKeys = true
    coerceInputValues = true
    explicitNulls = false
    encodeDefaults = true
}

@Serializable
data class User(
    val id: Long,
    val email: String? = null,
    val fullname: String? = null,
    val timezone: String? = null,
    @SerialName("default_workspace_id") val defaultWorkspaceId: Long? = null,
    @SerialName("beginning_of_week") val beginningOfWeek: Int? = null,
) {
    val displayName: String get() = fullname?.takeIf { it.isNotBlank() } ?: email ?: "User $id"
}

@Serializable
data class Workspace(val id: Long, val name: String = "", val admin: Boolean? = null)

@Serializable
data class Session(
    val user: User,
    val workspaces: List<Workspace> = emptyList(),
    @SerialName("api_base_url") val apiBaseUrl: String? = null,
    @SerialName("web_base_url") val webBaseUrl: String? = null,
)

@Serializable
data class Project(
    val id: Long,
    @SerialName("workspace_id") val workspaceId: Long? = null,
    @SerialName("client_id") val clientId: Long? = null,
    val name: String = "",
    val color: String? = null,
    val active: Boolean? = true,
    val billable: Boolean? = null,
    @SerialName("client_name") val clientName: String? = null,
)

@Serializable
data class Client(val id: Long, val name: String = "", val archived: Boolean? = false)

@Serializable
data class Tag(val id: Long, val name: String = "")

@Serializable
data class Favorite(
    @SerialName("favorite_id") @JsonNames("id") val favoriteId: Long = 0,
    @SerialName("workspace_id") val workspaceId: Long? = null,
    val description: String? = null,
    @SerialName("project_id") val projectId: Long? = null,
    @SerialName("task_id") val taskId: Long? = null,
    @SerialName("tag_ids") val tagIds: List<Long>? = null,
    val billable: Boolean? = null,
    val rank: Int? = null,
)

/** A time entry. Running entries have `stop == null` and a negative duration. Negative ids are local placeholders. */
@Serializable
data class TimeEntry(
    val id: Long,
    @SerialName("workspace_id") @JsonNames("wid") val workspaceId: Long = 0,
    @SerialName("project_id") @JsonNames("pid") val projectId: Long? = null,
    @SerialName("task_id") val taskId: Long? = null,
    val billable: Boolean = false,
    @Serializable(InstantSerializer::class) val start: Instant,
    @Serializable(InstantSerializer::class) val stop: Instant? = null,
    val duration: Long = 0,
    val description: String = "",
    @SerialName("tag_ids") val tagIds: List<Long> = emptyList(),
    val tags: List<String> = emptyList(),
    @SerialName("user_id") @JsonNames("uid") val userId: Long? = null,
    @SerialName("server_deleted_at") @Serializable(InstantSerializer::class) val serverDeletedAt: Instant? = null,
) {
    val isRunning: Boolean get() = stop == null
    val isDeleted: Boolean get() = serverDeletedAt != null
    val isLocalOnly: Boolean get() = id < 0

    fun elapsedSeconds(now: Instant = Instant.now()): Long =
        maxOf(0L, ((stop ?: now).epochSecond - start.epochSecond))
}

/** Payload to create (or start, when `stop == null`) an entry. */
@Serializable
data class NewEntry(
    val workspaceId: Long,
    val description: String = "",
    val projectId: Long? = null,
    val taskId: Long? = null,
    val tagIds: List<Long> = emptyList(),
    val billable: Boolean = false,
    @Serializable(InstantSerializer::class) val start: Instant,
    @Serializable(InstantSerializer::class) val stop: Instant? = null,
)

/** Partial update; null fields are left unchanged. `clearProject` sets project_id to null. */
@Serializable
data class EntryPatch(
    val description: String? = null,
    val projectId: Long? = null,
    val clearProject: Boolean = false,
    val tagIds: List<Long>? = null,
    val billable: Boolean? = null,
    @Serializable(InstantSerializer::class) val start: Instant? = null,
    @Serializable(InstantSerializer::class) val stop: Instant? = null,
) {
    val isEmpty: Boolean
        get() = description == null && projectId == null && !clearProject && tagIds == null &&
            billable == null && start == null && stop == null

    /** Later patches win field by field. */
    fun merged(later: EntryPatch): EntryPatch = EntryPatch(
        description = later.description ?: description,
        projectId = if (later.clearProject) null else later.projectId ?: projectId,
        clearProject = if (later.clearProject) true else if (later.projectId != null) false else clearProject,
        tagIds = later.tagIds ?: tagIds,
        billable = later.billable ?: billable,
        start = later.start ?: start,
        stop = later.stop ?: stop,
    )

    fun apply(e: TimeEntry): TimeEntry = e.copy(
        description = description ?: e.description,
        projectId = if (clearProject) null else projectId ?: e.projectId,
        tagIds = tagIds ?: e.tagIds,
        billable = billable ?: e.billable,
        start = start ?: e.start,
        stop = stop ?: e.stop,
    )
}

@Serializable
data class ReminderStatus(
    val date: String? = null,
    val hours: Double? = null,
    val state: String = "unknown",
    @Serializable(InstantSerializer::class) val deadline: Instant? = null,
    @SerialName("deadline_label") val deadlineLabel: String? = null,
    @SerialName("half_day_threshold_hours") val halfDayThresholdHours: Double? = null,
    val consequence: String? = null,
    @SerialName("today_hours") val todayHours: Double? = null,
)

/** Parsed `timetracker://connect?token=...&base=...` */
data class ConnectLink(val token: String, val base: String?) {
    companion object {
        fun parse(raw: String): ConnectLink? {
            val uri = try { URI(raw.trim()) } catch (_: Exception) { return null }
            if (!"timetracker".equals(uri.scheme, true) || !"connect".equals(uri.host ?: uri.authority, true)) return null
            val params = (uri.rawQuery ?: return null).split("&").mapNotNull {
                val i = it.indexOf('=')
                if (i <= 0) null else it.substring(0, i) to URLDecoder.decode(it.substring(i + 1), "UTF-8")
            }.toMap()
            val token = params["token"]?.takeIf { it.isNotBlank() } ?: return null
            val base = params["base"]?.takeIf {
                try { URI(it).scheme?.lowercase() in setOf("http", "https") } catch (_: Exception) { false }
            }
            return ConnectLink(token, base)
        }
    }
}

/** Incremental server-sent-events parser. Feed one line at a time (without the newline). */
class SSEParser {
    data class Event(val name: String, val id: String?, val data: String)

    private var name = "message"
    private var id: String? = null
    private val data = mutableListOf<String>()
    var lastId: String? = null
        private set

    fun feed(line: String): Event? {
        if (line.isEmpty()) {
            val out = if (data.isEmpty()) null else {
                if (id != null) lastId = id
                Event(name, id, data.joinToString("\n"))
            }
            name = "message"; data.clear(); id = null
            return out
        }
        if (line.startsWith(":")) return null
        val idx = line.indexOf(':')
        val field = if (idx < 0) line else line.substring(0, idx)
        var value = if (idx < 0) "" else line.substring(idx + 1)
        if (value.startsWith(" ")) value = value.substring(1)
        when (field) {
            "event" -> name = value
            "data" -> data.add(value)
            "id" -> id = value
        }
        return null
    }
}
