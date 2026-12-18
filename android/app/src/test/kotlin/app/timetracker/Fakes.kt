package app.timetracker

import app.timetracker.data.*
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.serialization.json.JsonObject
import java.time.Instant

fun entry(
    id: Long, start: String = "2026-10-20T09:00:00Z", stop: String? = "2026-10-20T10:00:00Z",
    description: String = "work", projectId: Long? = null, ws: Long = 1, billable: Boolean = false, tagIds: List<Long> = emptyList(),
) = TimeEntry(
    id = id, workspaceId = ws, projectId = projectId, billable = billable, start = Instant.parse(start),
    stop = stop?.let { Instant.parse(it) }, description = description, tagIds = tagIds,
)

/** In-memory server. `offline` makes every call fail like a dead network. */
class FakeApi : TimeTrackerApi {
    var offline = false
    var failWith: ApiException? = null
    val serverEntries = mutableListOf<TimeEntry>()
    var nextId = 1000L
    val calls = mutableListOf<String>()
    val updateBases = mutableListOf<JsonObject?>()
    var user = User(7, "demo@example.com", "Demo Member", "Europe/Madrid", 1, 1)
    var projects = listOf(Project(10, 1, 5, "Alpha", "#06aaf5", true, true, "Acme"))
    var favorites = mutableListOf<Favorite>()
    var reminder = ReminderStatus(state = "ok")
    var streamEvents: List<List<TimeEntry>> = emptyList()
    var prefs = JsonObject(emptyMap())

    private fun gate(name: String) {
        calls += name
        if (offline) throw ApiException(ApiException.Kind.NETWORK, message = "offline")
        failWith?.let { throw it }
    }

    override suspend fun session(): Session { gate("session"); return Session(user, listOf(Workspace(1, "Example Co"))) }
    override suspend fun projects(): List<Project> { gate("projects"); return projects }
    override suspend fun clients(): List<Client> { gate("clients"); return listOf(Client(5, "Acme")) }
    override suspend fun tags(): List<Tag> { gate("tags"); return listOf(Tag(1, "deep"), Tag(2, "admin")) }
    override suspend fun favorites(): List<Favorite> { gate("favorites"); return favorites.toList() }
    override suspend fun preferences(): JsonObject { gate("preferences"); return prefs }
    override suspend fun savePreferences(prefs: JsonObject): JsonObject { gate("savePreferences"); this.prefs = prefs; return prefs }
    override suspend fun currentEntry(): TimeEntry? { gate("current"); return serverEntries.firstOrNull { it.isRunning } }
    override suspend fun entries(from: Instant, to: Instant): List<TimeEntry> {
        gate("entries"); return serverEntries.filter { it.start >= from && it.start < to }.sortedByDescending { it.start }
    }

    override suspend fun createEntry(n: NewEntry, receipt: OfflineCreateReceipt?): TimeEntry {
        gate("create:${n.description}")
        // Starting a timer stops the running one at the new start, like the real server.
        serverEntries.replaceAll { if (it.isRunning) it.copy(stop = n.start) else it }
        val e = TimeEntry(nextId++, n.workspaceId, n.projectId, n.taskId, n.billable, n.start, n.stop, 0, n.description, n.tagIds)
        serverEntries += e
        return e
    }

    override suspend fun stopEntry(workspaceId: Long, id: Long, at: Instant): TimeEntry {
        gate("stop:$id")
        val i = serverEntries.indexOfFirst { it.id == id }
        if (i < 0) throw ApiException(ApiException.Kind.HTTP, 404, "not found")
        serverEntries[i] = serverEntries[i].copy(stop = at); return serverEntries[i]
    }

    override suspend fun updateEntry(workspaceId: Long, id: Long, patch: EntryPatch, base: JsonObject?): TimeEntry {
        gate("update:$id"); updateBases += base
        val i = serverEntries.indexOfFirst { it.id == id }
        if (i < 0) throw ApiException(ApiException.Kind.HTTP, 404, "not found")
        serverEntries[i] = patch.apply(serverEntries[i]); return serverEntries[i]
    }

    override suspend fun deleteEntry(workspaceId: Long, id: Long) {
        gate("delete:$id")
        if (!serverEntries.removeAll { it.id == id }) throw ApiException(ApiException.Kind.HTTP, 404, "not found")
    }

    override suspend fun createFavorite(workspaceId: Long, e: TimeEntry): Favorite {
        gate("createFavorite")
        return Favorite(favorites.size + 1L, workspaceId, e.description, e.projectId, null, e.tagIds, e.billable).also { favorites += it }
    }

    override suspend fun deleteFavorite(id: Long) { gate("deleteFavorite"); favorites.removeAll { it.favoriteId == id } }
    override suspend fun reminderStatus(): ReminderStatus { gate("reminders"); return reminder }
    override fun streamEntries(sinceEpoch: Long): Flow<List<TimeEntry>> =
        if (streamEvents.isEmpty()) emptyFlow() else kotlinx.coroutines.flow.flow { streamEvents.forEach { emit(it) } }
}
