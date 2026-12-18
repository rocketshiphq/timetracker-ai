package app.timetracker.data

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import java.io.IOException
import java.time.Instant
import java.time.temporal.ChronoUnit

data class Credentials(val baseUrl: String, val token: String)

interface CredentialStore {
    fun load(): Credentials?
    fun save(c: Credentials)
    fun clear()
}

class MemoryCredentialStore(private var c: Credentials? = null) : CredentialStore {
    override fun load() = c
    override fun save(c: Credentials) { this.c = c }
    override fun clear() { c = null }
}

data class RepoState(
    val connected: Boolean = false,
    val authFailed: Boolean = false,
    val user: User? = null,
    val workspaceId: Long? = null,
    val entries: List<TimeEntry> = emptyList(),
    val projects: List<Project> = emptyList(),
    val clients: List<Client> = emptyList(),
    val tags: List<Tag> = emptyList(),
    val favorites: List<Favorite> = emptyList(),
    val prefs: JsonObject = JsonObject(emptyMap()),
    val pending: Int = 0,
    val syncing: Boolean = false,
    val offline: Boolean = false,
    val lastError: String? = null,
    val lastSyncAt: Instant? = null,
    val live: Boolean = false,
    val recoveryRequired: Boolean = false,
) {
    val running: TimeEntry? get() = entries.firstOrNull { it.isRunning && !it.isDeleted }

    fun project(id: Long?): Project? = id?.let { pid -> projects.firstOrNull { it.id == pid } }
    fun clientName(p: Project?): String? = p?.clientName ?: p?.clientId?.let { cid -> clients.firstOrNull { it.id == cid }?.name }
}

@Serializable
private data class Cache(
    val user: User? = null,
    val workspaceId: Long? = null,
    val entries: List<TimeEntry> = emptyList(),
    val projects: List<Project> = emptyList(),
    val clients: List<Client> = emptyList(),
    val tags: List<Tag> = emptyList(),
    val favorites: List<Favorite> = emptyList(),
    val prefs: JsonObject = JsonObject(emptyMap()),
    val baseUrl: String? = null,
)

/**
 * Single source of truth: local cache + offline queue + the API. All timer mutations are applied locally first
 * (negative temp ids for new entries), queued, and replayed in order; [refresh] reconciles with the server.
 */
class TimeRepository(
    private val store: KeyValueStore,
    private val credentials: CredentialStore,
    private val apiFactory: (baseUrl: String, token: String) -> TimeTrackerApi,
    private val scope: CoroutineScope,
    private val clock: () -> Instant = { Instant.now() },
    private val scheduleSync: () -> Unit = {},
    private val autoFlush: Boolean = true,
    val historyDays: Long = 60,
) {
    val queue = OfflineQueue(store)
    private val _state = MutableStateFlow(RepoState())
    val state: StateFlow<RepoState> = _state.asStateFlow()
    private val syncMutex = Mutex()
    private val connectionEpoch = MutableStateFlow(0L)
    @Volatile private var apiCache: Pair<Credentials, TimeTrackerApi>? = null
    @Volatile private var lastSyncEpoch: Long = 0
    @Volatile private var cachedBaseUrl: String?

    init {
        val cache = store.get(CACHE_KEY)?.let { runCatching { TTJson.decodeFromString(Cache.serializer(), it) }.getOrNull() }
        cachedBaseUrl = cache?.baseUrl
        _state.value = RepoState(
            connected = credentials.load() != null,
            user = cache?.user, workspaceId = cache?.workspaceId,
            entries = cache?.entries.orEmpty(), projects = cache?.projects.orEmpty(), clients = cache?.clients.orEmpty(),
            tags = cache?.tags.orEmpty(), favorites = cache?.favorites.orEmpty(), prefs = cache?.prefs ?: JsonObject(emptyMap()),
            pending = queue.count, lastError = queue.lastError,
            recoveryRequired = queue.hasHeldChanges,
        )
    }

    companion object {
        private const val CACHE_KEY = "cache"
        private const val QUEUE_OWNER_MESSAGE =
            "Reconnect the account that recorded these changes and sync them before switching accounts."
    }

    private fun api(): TimeTrackerApi? = credentials.load()?.let { api(it) }

    private fun api(c: Credentials): TimeTrackerApi {
        apiCache?.let { if (it.first == c) return it.second }
        return apiFactory(c.baseUrl, c.token).also { apiCache = c to it }
    }

    val isConnected: Boolean get() = credentials.load() != null

    // MARK: connection

    /** Validates the credentials against /tt/v1/session, stores them and loads data. */
    suspend fun connect(baseUrl: String, token: String): Result<Session> {
        val base = baseUrl.trim().trimEnd('/')
        val tok = token.trim()
        if (tok.isEmpty() || !(base.startsWith("https://") || base.startsWith("http://"))) {
            return Result.failure(ApiException(ApiException.Kind.NOT_CONFIGURED, message = "bad URL"))
        }
        return try {
            val candidate = Credentials(base, tok)
            val candidateApi = apiFactory(base, tok)
            val session = candidateApi.session()
            syncMutex.withLock {
                val saved = credentials.load()
                val memberId = _state.value.user?.id
                val sameAccount = (cachedBaseUrl ?: saved?.baseUrl) == base &&
                    (memberId?.let { it == session.user.id } ?: (saved?.token == tok))
                if (!sameAccount) {
                    val knownOwner = cachedBaseUrl != null && memberId != null
                    if (saved != null || (knownOwner && !queue.isEmpty)) {
                        val message = if (queue.isEmpty) "Disconnect the current account before connecting another."
                        else QUEUE_OWNER_MESSAGE
                        throw ApiException(ApiException.Kind.HTTP, 409, message)
                    }
                    if (queue.isEmpty) store.put(CACHE_KEY, null) else queue.holdForRecovery(CACHE_KEY)
                    _state.value = RepoState(recoveryRequired = queue.hasHeldChanges)
                }
                credentials.save(candidate)
                apiCache = candidate to candidateApi
                cachedBaseUrl = base
                _state.update { it.copy(connected = true, authFailed = false, user = session.user, lastError = null) }
                connectionEpoch.update { it + 1 }
            }
            refresh()
            Result.success(session)
        } catch (e: ApiException) {
            Result.failure(e)
        } catch (e: IOException) {
            Result.failure(IllegalStateException("Could not save your Time Tracker connection.", e))
        }
    }

    suspend fun disconnect() = syncMutex.withLock {
        queue.clear(CACHE_KEY)
        credentials.clear()
        apiCache = null
        cachedBaseUrl = null
        lastSyncEpoch = 0
        _state.value = RepoState(recoveryRequired = queue.hasHeldChanges)
        connectionEpoch.update { it + 1 }
    }

    suspend fun holdSignedOutChanges() = syncMutex.withLock {
        if (credentials.load() != null || queue.isEmpty) return@withLock
        queue.holdForRecovery(CACHE_KEY)
        cachedBaseUrl = null
        _state.value = RepoState(recoveryRequired = true)
    }

    // MARK: sync

    private fun persist() {
        val s = _state.value
        runCatching {
            store.put(
                CACHE_KEY,
                TTJson.encodeToString(
                    Cache.serializer(),
                    Cache(s.user, s.workspaceId, s.entries, s.projects, s.clients, s.tags, s.favorites, s.prefs,
                        cachedBaseUrl),
                ),
            )
        }
    }

    private fun refreshQueueState(outcome: ReplayOutcome?) {
        _state.update {
            it.copy(
                pending = queue.count,
                lastError = when (outcome) {
                    is ReplayOutcome.Synced, ReplayOutcome.Empty -> null
                    is ReplayOutcome.Failed -> outcome.message
                    else -> queue.lastError ?: it.lastError
                },
                offline = outcome is ReplayOutcome.Offline,
            )
        }
    }

    /** Replays the offline queue. Safe to call from a worker or receiver. */
    suspend fun flush(): ReplayOutcome = syncMutex.withLock {
        val c = credentials.load() ?: return@withLock ReplayOutcome.Offline(queue.count)
        doFlush(api(c), c.baseUrl)
    }

    private fun verifyAccount(session: Session, expectedUserId: Long?) {
        if (expectedUserId != null && session.user.id != expectedUserId) {
            throw ApiException(ApiException.Kind.HTTP, 409, QUEUE_OWNER_MESSAGE)
        }
    }

    private suspend fun doFlush(api: TimeTrackerApi, baseUrl: String): ReplayOutcome {
        if (queue.isEmpty) {
            refreshQueueState(ReplayOutcome.Empty)
            persist()
            return ReplayOutcome.Empty
        }
        val userId = _state.value.user?.id
        if (userId == null || cachedBaseUrl != baseUrl) {
            return try {
                queue.holdForRecovery(CACHE_KEY)
                _state.value = RepoState(connected = isConnected, recoveryRequired = true)
                ReplayOutcome.Empty
            } catch (_: IOException) {
                _state.update { it.copy(lastError = "Could not hold unsynced work without a verified account.") }
                ReplayOutcome.Offline(queue.count)
            }
        }
        val outcome = try {
            verifyAccount(api.session(), userId)
            _state.update { it.copy(authFailed = false) }
            queue.replay(api, userId) { temp, created ->
                _state.update { s -> s.copy(entries = s.entries.map { if (it.id == temp) it.copy(id = created.id) else it }) }
            }
        } catch (e: ApiException) {
            if (e.kind == ApiException.Kind.UNAUTHORIZED) _state.update { it.copy(authFailed = true) }
            if (e.isTransient) ReplayOutcome.Offline(queue.count) else ReplayOutcome.Failed(e.message, queue.count)
        }
        refreshQueueState(outcome)
        if (outcome is ReplayOutcome.Offline) scheduleSync()
        persist()
        return outcome
    }

    private fun kickFlush() {
        _state.update { it.copy(pending = queue.count) }
        persist()
        if (autoFlush && isConnected) scope.launch { flush() }
        if (isConnected) scheduleSync()
    }

    /** Full reconciliation: flush the queue, then pull profile, metadata and recent entries. Returns true on success. */
    suspend fun refresh(): Boolean {
        return syncMutex.withLock {
            val c = credentials.load() ?: return@withLock false
            val api = api(c)
            _state.update { it.copy(syncing = true) }
            try {
                if (queue.isEmpty && cachedBaseUrl != null && cachedBaseUrl != c.baseUrl) {
                    throw ApiException(ApiException.Kind.HTTP, 409, "Disconnect the current account before connecting another.")
                }
                val outcome = doFlush(api, c.baseUrl)
                if (outcome is ReplayOutcome.Offline) return@withLock false
                val sess = api.session()
                // A failed create can signal that the account changed during replay.
                verifyAccount(sess, _state.value.user?.id)
                val now = clock()
                val from = now.minus(historyDays, ChronoUnit.DAYS).truncatedTo(ChronoUnit.DAYS)
                coroutineScope {
                    val projects = async { api.projects() }
                    val clients = async { api.clients() }
                    val tags = async { api.tags() }
                    val favorites = async { runCatching { api.favorites() }.getOrDefault(_state.value.favorites) }
                    val prefs = async { runCatching { api.preferences() }.getOrDefault(_state.value.prefs) }
                    val current = async { runCatching { api.currentEntry() }.getOrNull() }
                    val entries = async { api.entries(from, now.plus(1, ChronoUnit.DAYS)) }
                    val fetched = entries.await().filter { !it.isDeleted }
                    val cur = current.await()
                    _state.update { s ->
                        val merged = if (queue.isEmpty) {
                            val keepOld = s.entries.filter { it.id > 0 && it.start < from && !it.isRunning }
                            Totals.merge(keepOld, fetched + listOfNotNull(cur))
                        } else {
                            Totals.merge(s.entries, fetched)
                        }
                        val ws = s.workspaceId?.takeIf { id -> sess.workspaces.any { it.id == id } }
                            ?: sess.user.defaultWorkspaceId ?: sess.workspaces.firstOrNull()?.id
                        s.copy(
                            user = sess.user, workspaceId = ws, entries = merged,
                            projects = projects.await().sortedBy { it.name.lowercase() },
                            clients = clients.await(), tags = tags.await().sortedBy { it.name.lowercase() },
                            favorites = favorites.await(), prefs = prefs.await(),
                            lastSyncAt = now, offline = false, authFailed = false,
                            lastError = (outcome as? ReplayOutcome.Failed)?.message ?: queue.lastError,
                            pending = queue.count,
                        )
                    }
                }
                cachedBaseUrl = c.baseUrl
                lastSyncEpoch = clock().epochSecond
                persist()
                true
            } catch (e: ApiException) {
                _state.update {
                    it.copy(
                        offline = e.isTransient, authFailed = e.kind == ApiException.Kind.UNAUTHORIZED,
                        lastError = if (e.isTransient) it.lastError else e.message,
                    )
                }
                false
            } finally {
                _state.update { it.copy(syncing = false) }
            }
        }
    }

    /** Foreground live updates over SSE; reconnects with backoff until cancelled. */
    suspend fun runLive() = connectionEpoch.collectLatest { epoch ->
        val api = api() ?: return@collectLatest
        var backoff = 2_000L
        while (currentCoroutineContext().isActive) {
            val since = if (lastSyncEpoch > 0) lastSyncEpoch - 10 else clock().epochSecond - 60
            try {
                syncMutex.withLock {
                    if (connectionEpoch.value != epoch) return@collectLatest
                    _state.update { it.copy(live = true) }
                }
                api.streamEntries(since).collect { list ->
                    syncMutex.withLock {
                        if (connectionEpoch.value != epoch) return@withLock
                        backoff = 2_000L
                        lastSyncEpoch = clock().epochSecond
                        if (queue.isEmpty) {
                            _state.update { it.copy(entries = Totals.merge(it.entries, list), offline = false) }
                            persist()
                        }
                    }
                }
            } catch (e: ApiException) {
                if (e.kind == ApiException.Kind.UNAUTHORIZED) {
                    syncMutex.withLock {
                        if (connectionEpoch.value == epoch) _state.update { it.copy(authFailed = true) }
                    }
                    return@collectLatest
                }
            } finally {
                if (connectionEpoch.value == epoch) _state.update { it.copy(live = false) }
            }
            delay(backoff)
            backoff = minOf(backoff * 2, 60_000L)
        }
    }

    // MARK: timer actions (local first, then queued)

    private fun requireWorkspace(): Long = _state.value.workspaceId
        ?: _state.value.user?.defaultWorkspaceId ?: error("No workspace available yet")

    fun startTimer(
        description: String = "", projectId: Long? = null, tagIds: List<Long> = emptyList(),
        billable: Boolean = false, start: Instant = clock(),
    ): TimeEntry {
        require(projectId != null && projectId > 0) { "Not recorded. Choose a project and try again." }
        val ws = requireWorkspace()
        _state.value.running?.let { stopLocal(it, start) }
        val temp = queue.allocateTempId()
        val entry = TimeEntry(
            id = temp, workspaceId = ws, projectId = projectId, billable = billable, start = start, stop = null,
            duration = -start.epochSecond, description = description, tagIds = tagIds,
        )
        _state.update { it.copy(entries = Totals.merge(it.entries, listOf(entry))) }
        queue.enqueue(
            QueuedOperation.Create(temp, NewEntry(ws, description, projectId, null, tagIds, billable, start, null)),
        )
        kickFlush()
        return entry
    }

    private fun stopLocal(running: TimeEntry, at: Instant) {
        val stopAt = if (at < running.start) running.start else at
        _state.update { s ->
            s.copy(entries = s.entries.map {
                if (it.id == running.id) it.copy(stop = stopAt, duration = stopAt.epochSecond - it.start.epochSecond) else it
            })
        }
        queue.enqueue(QueuedOperation.Stop(running.id, running.workspaceId, stopAt))
    }

    fun stopTimer(at: Instant = clock()): TimeEntry? {
        val running = _state.value.running ?: return null
        stopLocal(running, at)
        kickFlush()
        return _state.value.entries.firstOrNull { it.id == running.id }
    }

    fun continueEntry(e: TimeEntry): TimeEntry =
        startTimer(e.description, e.projectId, e.tagIds, e.billable)

    fun addManual(
        description: String, projectId: Long?, tagIds: List<Long>, billable: Boolean, start: Instant, stop: Instant,
    ): TimeEntry {
        require(projectId != null && projectId > 0) { "Not recorded. Choose a project and try again." }
        require(stop > start) { "End must be after start" }
        val ws = requireWorkspace()
        val temp = queue.allocateTempId()
        val entry = TimeEntry(
            id = temp, workspaceId = ws, projectId = projectId, billable = billable, start = start, stop = stop,
            duration = stop.epochSecond - start.epochSecond, description = description, tagIds = tagIds,
        )
        _state.update { it.copy(entries = Totals.merge(it.entries, listOf(entry))) }
        queue.enqueue(QueuedOperation.Create(temp, NewEntry(ws, description, projectId, null, tagIds, billable, start, stop)))
        kickFlush()
        return entry
    }

    fun updateEntry(id: Long, patch: EntryPatch) {
        if (patch.isEmpty) return
        val current = _state.value.entries.firstOrNull { it.id == id } ?: return
        require(current.projectId == null || !patch.clearProject) { "Not recorded. Choose a project and try again." }
        val base = baseFor(current, patch)
        val updated = patch.apply(current).let {
            it.copy(duration = it.stop?.let { s -> s.epochSecond - it.start.epochSecond } ?: -it.start.epochSecond)
        }
        _state.update { s -> s.copy(entries = Totals.merge(s.entries.filter { it.id != id }, listOf(updated))) }
        queue.enqueue(QueuedOperation.Update(id, current.workspaceId, patch, base))
        kickFlush()
    }

    fun deleteEntry(id: Long) {
        val current = _state.value.entries.firstOrNull { it.id == id } ?: return
        _state.update { s -> s.copy(entries = s.entries.filter { it.id != id }) }
        queue.enqueue(QueuedOperation.Delete(id, current.workspaceId))
        kickFlush()
    }

    /** Loads older entries (e.g. when browsing previous weeks) into the cache. */
    suspend fun loadRange(from: Instant, to: Instant): Boolean = syncMutex.withLock {
        val api = api() ?: return@withLock false
        try {
            val fetched = api.entries(from, to).filter { !it.isDeleted }
            if (queue.isEmpty) { _state.update { it.copy(entries = Totals.merge(it.entries, fetched)) }; persist() }
            true
        } catch (_: ApiException) { false }
    }

    // MARK: favourites (online only)

    suspend fun addFavorite(e: TimeEntry): Result<Unit> = runApi { api ->
        api.createFavorite(e.workspaceId.takeIf { it > 0 } ?: requireWorkspace(), e)
        _state.update { it.copy(favorites = api.favorites()) }
        persist()
    }

    suspend fun removeFavorite(id: Long): Result<Unit> = runApi { api ->
        api.deleteFavorite(id)
        _state.update { s -> s.copy(favorites = s.favorites.filter { it.favoriteId != id }) }
        persist()
    }

    fun startFavorite(f: Favorite): TimeEntry =
        startTimer(f.description.orEmpty(), f.projectId, f.tagIds.orEmpty(), f.billable ?: false)

    private suspend fun runApi(block: suspend (TimeTrackerApi) -> Unit): Result<Unit> = syncMutex.withLock {
        val api = api() ?: return@withLock Result.failure(ApiException(ApiException.Kind.NOT_CONFIGURED, message = ""))
        try {
            block(api); Result.success(Unit)
        } catch (e: ApiException) {
            _state.update { it.copy(lastError = e.message) }
            Result.failure(e)
        }
    }

    // MARK: queue management

    fun retryQueue() { if (autoFlush) scope.launch { flush() } }
    fun discardBlocking() { queue.dropFirst(); _state.update { it.copy(pending = queue.count, lastError = queue.lastError) }; retryQueue() }

    /** Reminder status passthrough for workers. */
    suspend fun reminderStatus(): ReminderStatus? = try { api()?.reminderStatus() } catch (_: ApiException) { null }

    suspend fun freshPreferences(): JsonObject? = syncMutex.withLock {
        try {
            api()?.preferences()?.also { p -> _state.update { it.copy(prefs = p) }; persist() }
        } catch (_: ApiException) { null }
    }

    // Small string settings in the same store (e.g. reminder bookkeeping).
    fun setting(key: String): String? = store.get("setting.$key")
    fun putSetting(key: String, value: String?) = store.put("setting.$key", value)
}
