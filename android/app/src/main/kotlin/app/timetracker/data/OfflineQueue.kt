package app.timetracker.data

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.io.IOException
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
    // Older builds never saved whether they had already sent a create.
    val createSubmitted: Boolean? = null,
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
    private var inFlightId: String? = null
    private class LegacyCreateWithoutReceipt : Exception()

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
            val createIdx = if (unsentTemp) items.indexOfFirst {
                it.op is QueuedOperation.Create && it.op.tempId == op.targetId && it.createSubmitted == false
            } else -1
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
                    if (lastOp is QueuedOperation.Update && lastOp.id == op.id && last.id != inFlightId) {
                        val base = JsonObject((op.base ?: JsonObject(emptyMap())) + (lastOp.base ?: JsonObject(emptyMap())))
                        items[items.size - 1] = last.copy(
                            op = lastOp.copy(patch = lastOp.patch.merged(op.patch), base = base.takeIf { it.isNotEmpty() }),
                        )
                        return
                    }
                }
                else -> {}
            }
            items.add(QueueItem(op = op, createSubmitted = if (op is QueuedOperation.Create) false else null))
        } finally {
            save()
        }
    }

    /** Discard the first (blocking) item, e.g. after a permanent failure the user chose to drop. */
    fun dropFirst() = synchronized(lock) {
        if (items.isNotEmpty() && inFlightId == null) { items.removeAt(0); save() }
    }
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
    suspend fun replay(api: TimeTrackerApi, userId: Long, onCreated: ((Long, TimeEntry) -> Unit)? = null): ReplayOutcome {
        if (isEmpty) return ReplayOutcome.Empty
        var sent = 0
        while (true) {
            val item = try { nextOperation() } catch (_: LegacyCreateWithoutReceipt) {
                return ReplayOutcome.Failed("Check whether this earlier offline entry was recorded before clearing the pending change.", count)
            } catch (_: IOException) {
                return ReplayOutcome.Failed("Could not save offline sync progress on this device.", count)
            } ?: return ReplayOutcome.Synced(sent)
            val op = item.op
            var created: TimeEntry? = null
            try {
                when (op) {
                    is QueuedOperation.Create -> {
                        if (resolve(op.tempId) == op.tempId) {
                            val receipt = OfflineCreateReceipt(userId, "tmp-${item.id.replace("-", "")}")
                            created = api.createEntry(op.entry, receipt)
                        }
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
                synchronized(lock) { inFlightId = null }
                throw e
            } catch (e: Exception) {
                return noteFailure(ApiException(ApiException.Kind.NETWORK, message = e.message ?: "error"))
            }
            if (!finishOperation(item, created)) {
                return ReplayOutcome.Failed("Could not save offline sync progress on this device.", count)
            }
            if (op is QueuedOperation.Create && created != null) onCreated?.invoke(op.tempId, created)
            sent += 1
        }
    }

    private fun nextOperation(): QueueItem? = synchronized(lock) {
        val first = items.firstOrNull() ?: return null
        val create = first.op as? QueuedOperation.Create
        val needsReceipt = create != null && idMap[create.tempId] == null
        if (needsReceipt && first.createSubmitted == null) throw LegacyCreateWithoutReceipt()
        val item = if (needsReceipt && first.createSubmitted == false) {
            first.copy(createSubmitted = true).also {
                items[0] = it
                try { store.put(key, encode()) } catch (error: IOException) {
                    items[0] = first
                    throw error
                }
            }
        } else first
        inFlightId = item.id
        item.copy(op = remap(item.op))
    }

    private fun finishOperation(item: QueueItem, created: TimeEntry?): Boolean = synchronized(lock) {
        val first = items.firstOrNull()
        inFlightId = null
        if (first?.id != item.id) return false
        val tempId = (first.op as? QueuedOperation.Create)?.tempId
        val previousId = tempId?.let { idMap[it] }
        if (tempId != null && created != null) idMap[tempId] = created.id
        items.removeAt(0)
        try {
            store.put(key, encode())
            true
        } catch (_: IOException) {
            items.add(0, first)
            if (tempId != null) {
                if (previousId != null) idMap[tempId] = previousId else idMap.remove(tempId)
            }
            false
        }
    }

    private fun noteFailure(e: ApiException): ReplayOutcome = synchronized(lock) {
        val first = items.firstOrNull()
        if (first != null && first.id == inFlightId) {
            val rejected = e.projectRequiredBeforeRecording && first.op is QueuedOperation.Create && first.op.entry.projectId == null
            items[0] = first.copy(attempts = first.attempts + 1, lastError = e.message,
                createSubmitted = if (rejected) false else first.createSubmitted)
        }
        inFlightId = null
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
