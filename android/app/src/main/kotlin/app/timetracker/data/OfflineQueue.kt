package app.timetracker.data

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.time.Instant
import java.util.UUID

/** Tiny persistence seam: DataStore on device, a map in tests. */
interface KeyValueStore {
    fun get(key: String): String?
    fun put(key: String, value: String?)
    fun putAll(values: Map<String, String?>)
}

class MemoryStore : KeyValueStore {
    private val map = HashMap<String, String>()
    @Synchronized override fun get(key: String): String? = map[key]
    @Synchronized override fun put(key: String, value: String?) { if (value == null) map.remove(key) else map[key] = value }
    @Synchronized override fun putAll(values: Map<String, String?>) { values.forEach { (key, value) -> put(key, value) } }
}

/**
 * A mutation recorded while offline (or before it could be sent). Entries created locally use negative temporary
 * ids that are remapped to server ids during replay. `Update.base` carries the server-known values of the fields
 * the user changed, sent as `_base` so the server merges per field (docs/API.md "Per-field offline merge").
 */
@Serializable
sealed class QueuedOperation {
    abstract val targetId: Long

    @Serializable @SerialName("create")
    data class Create(val tempId: Long, val entry: NewEntry) : QueuedOperation() { override val targetId get() = tempId }

    @Serializable @SerialName("stop")
    data class Stop(val id: Long, val workspaceId: Long, @Serializable(InstantSerializer::class) val at: Instant) : QueuedOperation() {
        override val targetId get() = id
    }

    @Serializable @SerialName("update")
    data class Update(val id: Long, val workspaceId: Long, val patch: EntryPatch, val base: JsonObject? = null) : QueuedOperation() {
        override val targetId get() = id
    }

    @Serializable @SerialName("delete")
    data class Delete(val id: Long, val workspaceId: Long) : QueuedOperation() { override val targetId get() = id }

    val summary: String
        get() = when (this) {
            is Create -> if (entry.stop == null) "start ${entry.description}" else "create ${entry.description}"
            is Stop -> "stop"
            is Update -> "update"
            is Delete -> "delete"
        }
}

@Serializable
data class QueueItem(
    val id: String = UUID.randomUUID().toString(),
    val op: QueuedOperation,
    val createdAt: Long = System.currentTimeMillis(),
    val attempts: Int = 0,
    val lastError: String? = null,
)

sealed class ReplayOutcome {
    data object Empty : ReplayOutcome()
    data class Synced(val sent: Int) : ReplayOutcome()
    /** Stopped on a transient error (offline, 5xx); remaining items stay queued. */
    data class Offline(val remaining: Int) : ReplayOutcome()
    /** Stopped on a permanent error for the first remaining item (needs retry or discard). */
    data class Failed(val message: String, val remaining: Int) : ReplayOutcome()
}

/** Ordered, persisted queue of pending mutations with temp-id remapping. */
class OfflineQueue(private val store: KeyValueStore = MemoryStore(), private val key: String = "queue") {
    @Serializable
    private data class Persisted(
        val items: List<QueueItem> = emptyList(),
        val idMap: Map<Long, Long> = emptyMap(),
        val nextTempId: Long = -1,
    )

    private val lock = Any()
    private var items = mutableListOf<QueueItem>()
    private val idMap = HashMap<Long, Long>()
    private var nextTempId = -1L

    init { load() }

    val pending: List<QueueItem> get() = synchronized(lock) { items.toList() }
    val count: Int get() = synchronized(lock) { items.size }
    val isEmpty: Boolean get() = count == 0
    val lastError: String? get() = synchronized(lock) { items.firstOrNull()?.lastError }
    val idMapping: Map<Long, Long> get() = synchronized(lock) { idMap.toMap() }
    val hasHeldChanges: Boolean get() = store.get("$key.recovery") != null

    fun allocateTempId(): Long = synchronized(lock) { val id = nextTempId; nextTempId -= 1; save(); id }
    fun resolve(id: Long): Long = synchronized(lock) { idMap[id] ?: id }

    /**
     * Append an operation, coalescing where that is lossless:
     *  - delete of a still-unsent temp entry removes its create/updates/stop entirely;
     *  - update/stop of a still-unsent temp entry folds into its create;
     *  - consecutive updates of the same entry merge (earliest `_base` wins per field, latest value wins).
     */
    fun enqueue(op: QueuedOperation): Unit = synchronized(lock) {
        try {
            val unsentTemp = op.targetId < 0 && idMap[op.targetId] == null
            val createIdx = if (unsentTemp) items.indexOfFirst { it.op is QueuedOperation.Create && it.op.tempId == op.targetId } else -1
            when {
                op is QueuedOperation.Delete && createIdx >= 0 -> { items.removeAll { it.op.targetId == op.id }; return }
                op is QueuedOperation.Update && createIdx >= 0 -> {
                    val c = items[createIdx].op as QueuedOperation.Create
                    val e = c.entry
                    val p = op.patch
                    items[createIdx] = items[createIdx].copy(
                        op = c.copy(
                            entry = e.copy(
                                description = p.description ?: e.description,
                                projectId = if (p.clearProject) null else p.projectId ?: e.projectId,
                                tagIds = p.tagIds ?: e.tagIds,
                                billable = p.billable ?: e.billable,
                                start = p.start ?: e.start,
                                stop = p.stop ?: e.stop,
                            ),
                        ),
                    )
                    return
                }
                op is QueuedOperation.Stop && createIdx >= 0 -> {
                    val c = items[createIdx].op as QueuedOperation.Create
                    items[createIdx] = items[createIdx].copy(op = c.copy(entry = c.entry.copy(stop = op.at)))
                    return
                }
                op is QueuedOperation.Update -> {
                    val last = items.lastOrNull()
                    val lastOp = last?.op
                    if (lastOp is QueuedOperation.Update && lastOp.id == op.id) {
                        val base = JsonObject((op.base ?: JsonObject(emptyMap())) + (lastOp.base ?: JsonObject(emptyMap())))
                        items[items.size - 1] = last.copy(
                            op = lastOp.copy(patch = lastOp.patch.merged(op.patch), base = base.takeIf { it.isNotEmpty() }),
                        )
                        return
                    }
                }
                else -> {}
            }
            items.add(QueueItem(op = op))
        } finally {
            save()
        }
    }

    /** Discard the first (blocking) item, e.g. after a permanent failure the user chose to drop. */
    fun dropFirst() = synchronized(lock) { if (items.isNotEmpty()) items.removeAt(0); save() }
    fun clear(cacheKey: String) = synchronized(lock) {
        store.putAll(mapOf(key to null, cacheKey to null))
        items.clear()
        idMap.clear()
    }

    fun holdForRecovery(cacheKey: String) = synchronized(lock) {
        val recoveryKey = "$key.recovery" + if (hasHeldChanges) ".${UUID.randomUUID()}" else ""
        store.putAll(mapOf(
            recoveryKey to encode(),
            "$recoveryKey.cache" to store.get(cacheKey),
            key to null,
            cacheKey to null,
        ))
        items.clear()
        idMap.clear()
    }

    private fun remap(op: QueuedOperation): QueuedOperation = when (op) {
        is QueuedOperation.Create -> op
        is QueuedOperation.Stop -> op.copy(id = idMap[op.id] ?: op.id)
        is QueuedOperation.Update -> op.copy(id = idMap[op.id] ?: op.id)
        is QueuedOperation.Delete -> op.copy(id = idMap[op.id] ?: op.id)
    }

    /**
     * Replays pending items in order and stops at the first failure. Calls [onCreated] when a temp id is
     * resolved so the caller can swap it in local state.
     */
    suspend fun replay(api: TimeTrackerApi, onCreated: ((Long, TimeEntry) -> Unit)? = null): ReplayOutcome {
        if (isEmpty) return ReplayOutcome.Empty
        var sent = 0
        while (true) {
            val op = synchronized(lock) { items.firstOrNull()?.let { remap(it.op) } } ?: return ReplayOutcome.Synced(sent)
            try {
                when (op) {
                    is QueuedOperation.Create -> {
                        val created = api.createEntry(op.entry)
                        synchronized(lock) { idMap[op.tempId] = created.id; save() }
                        onCreated?.invoke(op.tempId, created)
                    }
                    is QueuedOperation.Stop -> {
                        if (op.id < 0) throw ApiException(ApiException.Kind.HTTP, 400, "Unresolved temporary id")
                        api.stopEntry(op.workspaceId, op.id, op.at)
                    }
                    is QueuedOperation.Update -> {
                        if (op.id < 0) throw ApiException(ApiException.Kind.HTTP, 400, "Unresolved temporary id")
                        api.updateEntry(op.workspaceId, op.id, op.patch, op.base)
                    }
                    is QueuedOperation.Delete -> if (op.id >= 0) api.deleteEntry(op.workspaceId, op.id)
                }
            } catch (e: ApiException) {
                // A delete of something already gone counts as done.
                if (!(op is QueuedOperation.Delete && e.kind == ApiException.Kind.HTTP && e.status == 404)) return noteFailure(e)
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                return noteFailure(ApiException(ApiException.Kind.NETWORK, message = e.message ?: "error"))
            }
            dropFirst()
            sent += 1
        }
    }

    private fun noteFailure(e: ApiException): ReplayOutcome = synchronized(lock) {
        if (items.isNotEmpty()) items[0] = items[0].copy(attempts = items[0].attempts + 1, lastError = e.message)
        save()
        if (e.isTransient) ReplayOutcome.Offline(items.size) else ReplayOutcome.Failed(e.message, items.size)
    }

    private fun save() {
        runCatching { store.put(key, encode()) }
    }

    private fun encode() = TTJson.encodeToString(
        Persisted.serializer(), Persisted(items.toList(), idMap.toMap(), nextTempId),
    )

    private fun load() {
        val raw = store.get(key) ?: return
        runCatching { TTJson.decodeFromString(Persisted.serializer(), raw) }.getOrNull()?.let {
            items = it.items.toMutableList(); idMap.putAll(it.idMap); nextTempId = minOf(it.nextTempId, -1)
        }
    }
}

/** Builds the `_base` object: the values the client last saw for the fields in [patch]. */
fun baseFor(entry: TimeEntry, patch: EntryPatch): JsonObject {
    val m = LinkedHashMap<String, JsonElement>()
    if (patch.description != null) m["description"] = JsonPrimitive(entry.description)
    if (patch.projectId != null || patch.clearProject) m["project_id"] = entry.projectId?.let { JsonPrimitive(it) } ?: JsonNull
    if (patch.tagIds != null) m["tag_ids"] = kotlinx.serialization.json.JsonArray(entry.tagIds.map { JsonPrimitive(it) })
    if (patch.billable != null) m["billable"] = JsonPrimitive(entry.billable)
    if (patch.start != null) m["start"] = JsonPrimitive(TTDate.format(entry.start))
    if (patch.stop != null) m["stop"] = entry.stop?.let { JsonPrimitive(TTDate.format(it)) } ?: JsonNull
    return JsonObject(m)
}
