package app.timetracker

import app.timetracker.data.*
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.time.Instant

@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class RepositoryTest {
    private val now = Instant.parse("2026-10-21T10:00:00Z")
    private var clockNow = now

    private fun repo(
        api: FakeApi = FakeApi(), store: KeyValueStore = MemoryStore(),
        creds: CredentialStore = MemoryCredentialStore(Credentials("http://x", "t")),
    ) = TimeRepository(store, creds, { _, _ -> api }, CoroutineScope(Job()), clock = { clockNow }, autoFlush = false)

    @Test fun refreshLoadsEverythingAndPicksWorkspace() = runTest {
        val api = FakeApi().apply {
            serverEntries += entry(1, "2026-10-20T09:00:00Z", "2026-10-20T10:00:00Z")
            serverEntries += entry(2, "2026-10-21T09:00:00Z", null, "running")
        }
        val r = repo(api)
        assertTrue(r.refresh())
        val s = r.state.value
        assertEquals(1L, s.workspaceId); assertEquals("Demo Member", s.user?.displayName)
        assertEquals(2, s.entries.size); assertEquals("running", s.running?.description)
        assertEquals("Alpha", s.project(10)?.name); assertEquals("Acme", s.clientName(s.project(10)))
        assertEquals(2, s.tags.size); assertNotNull(s.lastSyncAt)
    }

    @Test fun startTimerOfflineThenReplays() = runTest {
        val api = FakeApi(); val r = repo(api); r.refresh()
        api.offline = true
        val e = r.startTimer("deep work", projectId = 10, tagIds = listOf(1), billable = true)
        assertTrue(e.id < 0)
        assertEquals(e.id, r.state.value.running?.id); assertEquals(1, r.state.value.pending)
        assertTrue(r.flush() is ReplayOutcome.Offline)
        assertEquals(1, r.state.value.pending); assertTrue(r.state.value.offline)

        api.offline = false
        assertEquals(ReplayOutcome.Synced(1), r.flush())
        assertEquals(0, r.state.value.pending)
        val server = api.serverEntries.single()
        assertEquals("deep work", server.description); assertEquals(10L, server.projectId); assertEquals(listOf(1L), server.tagIds)
        assertEquals(server.id, r.state.value.running?.id) // temp id swapped for the server id
    }

    @Test fun startAndStopWhileOfflineSendsSingleCompletedEntry() = runTest {
        val api = FakeApi(); val r = repo(api); r.refresh()
        api.offline = true
        r.startTimer("quick", projectId = 10)
        clockNow = now.plusSeconds(300)
        val stopped = r.stopTimer()!!
        assertEquals(clockNow, stopped.stop); assertNull(r.state.value.running)
        assertEquals(1, r.queue.count) // stop folded into the unsent create
        api.offline = false; api.calls.clear()
        r.flush()
        assertEquals(listOf("session", "create:quick"), api.calls)
        assertEquals(clockNow, api.serverEntries.single().stop)
    }

    @Test fun startingStopsRunningEntryAtNewStart() = runTest {
        val api = FakeApi().apply { serverEntries += entry(1, "2026-10-21T09:00:00Z", null, "first") }
        val r = repo(api); r.refresh()
        assertThrows(IllegalArgumentException::class.java) { r.startTimer("Unassigned", start = now) }
        assertEquals(1L, r.state.value.running?.id)
        assertEquals(0, r.queue.count)
        r.startTimer("second", projectId = 10, start = now)
        val s = r.state.value
        assertEquals("second", s.running?.description)
        assertEquals(now, s.entries.first { it.id == 1L }.stop)
        r.flush()
        assertEquals(listOf("stop:1", "create:second"), api.calls.filter { it.startsWith("stop") || it.startsWith("create") })
        assertEquals(now, api.serverEntries.first { it.id == 1L }.stop)
    }

    @Test fun continueCopiesFields() = runTest {
        val api = FakeApi().apply { serverEntries += entry(1, projectId = 10, billable = true, tagIds = listOf(2), description = "again") }
        val r = repo(api); r.refresh()
        val e = r.continueEntry(r.state.value.entries.first())
        assertEquals("again", e.description); assertEquals(10L, e.projectId); assertTrue(e.billable); assertEquals(listOf(2L), e.tagIds)
    }

    @Test fun editSendsBaseAndAppliesLocally() = runTest {
        val api = FakeApi().apply { serverEntries += entry(1, description = "old", projectId = 10) }
        val r = repo(api); r.refresh()
        assertThrows(IllegalArgumentException::class.java) { r.updateEntry(1, EntryPatch(clearProject = true)) }
        r.updateEntry(1, EntryPatch(description = "new", projectId = 11))
        assertEquals("new", r.state.value.entries.single().description); assertEquals(11L, r.state.value.entries.single().projectId)
        r.flush()
        val base = api.updateBases.single()!!
        assertEquals(JsonPrimitive("old"), base["description"]); assertEquals(JsonPrimitive(10L), base["project_id"])
        assertEquals("new", api.serverEntries.single().description)
    }

    @Test fun deleteAndManualEntry() = runTest {
        val api = FakeApi().apply { serverEntries += entry(1) }
        val r = repo(api); r.refresh()
        r.deleteEntry(1)
        assertTrue(r.state.value.entries.isEmpty())
        val m = r.addManual("back-dated", 10, emptyList(), false, now.minusSeconds(86400 * 3), now.minusSeconds(86400 * 3 - 5400))
        assertEquals(5400L, m.elapsedSeconds())
        r.flush()
        assertEquals(listOf("delete:1", "create:back-dated"), api.calls.filter { it.startsWith("delete") || it.startsWith("create") })
        assertEquals("back-dated", api.serverEntries.single().description)
    }

    @Test fun manualEntryRejectsEndBeforeStart() = runTest {
        val r = repo(); r.refresh()
        assertThrows(IllegalArgumentException::class.java) { r.addManual("x", 10, emptyList(), false, now, now.minusSeconds(5)) }
    }

    @Test fun refreshDoesNotClobberPendingLocalChanges() = runTest {
        val api = FakeApi().apply { serverEntries += entry(1, description = "server") }
        val r = repo(api); r.refresh()
        api.offline = true
        r.updateEntry(1, EntryPatch(description = "local edit"))
        api.offline = false
        // queue replays first during refresh, so the edit reaches the server and survives
        assertTrue(r.refresh())
        assertEquals("local edit", r.state.value.entries.single().description)
        assertEquals("local edit", api.serverEntries.single().description)
    }

    @Test fun cachePersistsAcrossRestartAndWorksOffline() = runTest {
        val store = MemoryStore(); val api = FakeApi().apply { serverEntries += entry(1, "2026-10-21T09:00:00Z", null, "cached") }
        repo(api, store).refresh()
        api.offline = true
        val r2 = repo(api, store)
        assertEquals("cached", r2.state.value.running?.description)
        assertFalse(r2.refresh()); assertTrue(r2.state.value.offline)
        assertEquals("cached", r2.state.value.running?.description) // still usable offline
    }

    @Test fun unauthorizedMarksAuthFailed() = runTest {
        val api = FakeApi().apply { failWith = ApiException(ApiException.Kind.UNAUTHORIZED, 401, "x") }
        val r = repo(api)
        assertFalse(r.refresh()); assertTrue(r.state.value.authFailed)
    }

    @Test fun connectValidatesStoresAndDisconnectClears() = runTest {
        val api = FakeApi(); val creds = MemoryCredentialStore()
        val r = repo(api, creds = creds)
        assertFalse(r.isConnected)
        assertTrue(r.connect("ftp://bad", "t").isFailure)
        assertTrue(r.connect("https://api.example.com/", " secret ").isSuccess)
        assertEquals(Credentials("https://api.example.com", "secret"), creds.load())
        assertTrue(r.state.value.connected); assertEquals(1L, r.state.value.workspaceId)
        r.disconnect()
        assertNull(creds.load()); assertFalse(r.state.value.connected); assertTrue(r.state.value.entries.isEmpty())
    }

    @Test fun connectFailureDoesNotStoreCredentials() = runTest {
        val api = FakeApi().apply { failWith = ApiException(ApiException.Kind.UNAUTHORIZED, 403, "Incorrect username and/or password") }
        val creds = MemoryCredentialStore(); val r = repo(api, creds = creds)
        assertTrue(r.connect("https://api.example.com", "bad").isFailure)
        assertNull(creds.load())
    }

    @Test fun reconnectKeepsPendingChangesWithTheirAccountAfterRelaunch() = runTest {
        val originalCredentials = Credentials("https://api.example.com", "original")
        val credentials = MemoryCredentialStore(originalCredentials)
        val store = MemoryStore()
        val original = FakeApi()
        val otherMember = FakeApi().apply { user = user.copy(id = 8) }
        val otherServer = FakeApi()
        fun reopen() = TimeRepository(
            store, credentials,
            { base, token ->
                when {
                    base != originalCredentials.baseUrl -> otherServer
                    token == "other-member" -> otherMember
                    else -> original
                }
            },
            backgroundScope, clock = { now }, autoFlush = false,
        )

        val first = reopen()
        assertTrue(first.refresh())
        original.offline = true
        first.startTimer("Pending work", projectId = 10)
        assertEquals(ReplayOutcome.Offline(1), first.flush())

        val relaunched = reopen()
        assertTrue(relaunched.connect(originalCredentials.baseUrl, "other-member").isFailure)
        assertTrue(relaunched.connect("https://other.example.com", "other-server").isFailure)
        assertEquals(listOf("session"), otherMember.calls)
        assertEquals(listOf("session"), otherServer.calls)
        assertEquals(originalCredentials, credentials.load())
        assertEquals("Pending work", relaunched.state.value.running?.description)
        assertEquals(1, relaunched.queue.count)

        credentials.clear()
        val restored = reopen()
        assertTrue(restored.connect(originalCredentials.baseUrl, "other-member").isFailure)
        original.offline = false
        assertTrue(restored.connect(originalCredentials.baseUrl, "renewed").isSuccess)
        assertEquals("renewed", credentials.load()?.token)
        assertEquals("Pending work", original.serverEntries.single().description)
        assertTrue(restored.queue.isEmpty)
    }

    @Test fun failedQueueClearDoesNotDisconnectTheOwner() = runTest {
        val memory = MemoryStore()
        var failWrites = false
        val store = object : KeyValueStore by memory {
            override fun putAll(values: Map<String, String?>) {
                if (failWrites) throw IOException("Storage unavailable")
                memory.putAll(values)
            }
        }
        val originalCredentials = Credentials("https://api.example.com", "first")
        val credentials = MemoryCredentialStore(originalCredentials)
        val repository = repo(store = store, creds = credentials)
        assertTrue(repository.refresh())
        repository.startTimer("Pending work", projectId = 10)
        failWrites = true

        assertTrue(runCatching { repository.disconnect() }.isFailure)
        assertEquals(originalCredentials, credentials.load())
        assertTrue(repository.state.value.connected)
        assertEquals(1, repository.queue.count)
        assertEquals(1, OfflineQueue(memory).count)
    }

    @Test fun emptyQueueCannotMoveCacheToAnotherServerWithTheSameUserId() = runTest {
        val api = FakeApi()
        val store = MemoryStore()
        val creds = MemoryCredentialStore(Credentials("http://x", "t"))
        val r = repo(api, store, creds)
        assertTrue(r.refresh())
        val original = store.get("cache")
        creds.save(Credentials("http://y", "t"))
        api.calls.clear()
        assertFalse(r.refresh())
        assertTrue(api.calls.isEmpty())
        assertEquals(original, store.get("cache"))
        creds.save(Credentials("http://x", "t"))
        assertTrue(r.refresh())
    }

    @Test fun refreshPreservesCreateOwnerWhenAccountChangesDuringReplay() = runTest {
        val store = MemoryStore()
        val server = FakeApi()
        val owner = server.user
        val receipts = mutableListOf<OfflineCreateReceipt>()
        var switchOnCreate = true
        val api = object : TimeTrackerApi by server {
            override suspend fun createEntry(n: NewEntry, receipt: OfflineCreateReceipt?): TimeEntry {
                val submitted = requireNotNull(receipt)
                receipts += submitted
                if (switchOnCreate) server.user = owner.copy(id = 8)
                if (submitted.expectedUserId != server.user.id) {
                    throw ApiException(ApiException.Kind.HTTP, 409, "The offline entry belongs to a different signed-in account")
                }
                return server.createEntry(n, submitted)
            }
        }
        fun reopen() = TimeRepository(
            store, MemoryCredentialStore(Credentials("http://x", "t")), { _, _ -> api },
            backgroundScope, clock = { now }, autoFlush = false,
        )

        val first = reopen()
        assertTrue(first.refresh())
        first.startTimer("Pending work", projectId = 10)
        assertFalse(first.refresh())
        val originalReceipt = receipts.single()
        assertEquals(owner.id, originalReceipt.expectedUserId)

        val restarted = reopen()
        assertEquals(owner.id, restarted.state.value.user?.id)
        assertEquals("Pending work", restarted.state.value.running?.description)
        assertTrue(restarted.flush() is ReplayOutcome.Failed)
        assertEquals(1, restarted.queue.count)
        assertEquals(listOf(originalReceipt), receipts)
        assertTrue(server.serverEntries.isEmpty())

        switchOnCreate = false
        server.user = owner
        assertEquals(ReplayOutcome.Synced(1), restarted.flush())
        assertEquals(listOf(originalReceipt, originalReceipt), receipts)
        assertEquals("Pending work", server.serverEntries.single().description)
    }

    @Test fun mismatchedSessionBlocksQueuedStopsUpdatesAndDeletes() = runTest {
        val api = FakeApi().apply {
            serverEntries += entry(1, stop = null)
            serverEntries += entry(2, description = "Before update")
            serverEntries += entry(3)
        }
        val owner = api.user
        val r = repo(api)
        assertTrue(r.refresh())
        r.stopTimer(now)
        r.updateEntry(2, EntryPatch(description = "After update"))
        r.deleteEntry(3)
        val pending = r.queue.pending
        api.user = owner.copy(id = 8)
        api.calls.clear()

        assertTrue(r.flush() is ReplayOutcome.Failed)
        assertFalse(r.refresh())
        assertTrue(api.calls.isNotEmpty())
        assertTrue(api.calls.all { it == "session" })
        assertEquals(pending, r.queue.pending)
        assertEquals(owner.id, r.state.value.user?.id)

        api.user = owner
        api.calls.clear()
        assertEquals(ReplayOutcome.Synced(3), r.flush())
        assertEquals(listOf("session", "stop:1", "update:2", "delete:3"), api.calls)
    }

    @Test fun unownedLegacyQueueIsPreservedWithoutBlockingSignIn() = runTest {
        val store = MemoryStore()
        val originalCredentials = Credentials("https://api.example.com", "first")
        val credentials = MemoryCredentialStore(originalCredentials)
        val previous = repo(store = store, creds = credentials)
        assertTrue(previous.refresh())
        previous.startTimer("Pending work", projectId = 10)
        val legacyQueue = store.get("queue")
        val cache = TTJson.parseToJsonElement(requireNotNull(store.get("cache"))).jsonObject
        store.put("cache", JsonObject(cache - "baseUrl").toString())
        credentials.clear()

        val replacement = FakeApi().apply { user = user.copy(id = 8) }
        val relaunched = repo(replacement, store, credentials)
        assertTrue(relaunched.connect(originalCredentials.baseUrl, "second").isSuccess)
        assertTrue(relaunched.state.value.connected)
        assertTrue(relaunched.state.value.recoveryRequired)
        assertTrue(relaunched.queue.isEmpty)
        assertTrue(replacement.serverEntries.isEmpty())
        assertEquals(legacyQueue, store.get("queue.recovery"))
    }

    @Test fun signedOutMemberCanSetPendingChangesAside() = runTest {
        val store = MemoryStore()
        val credentials = MemoryCredentialStore(Credentials("https://api.example.com", "first"))
        val previous = repo(store = store, creds = credentials)
        assertTrue(previous.refresh())
        previous.startTimer("Pending work", projectId = 10)
        val pendingQueue = store.get("queue")
        credentials.clear()

        val replacement = FakeApi().apply { user = user.copy(id = 8) }
        val relaunched = repo(replacement, store, credentials)
        assertTrue(relaunched.connect("https://api.example.com", "second").isFailure)
        relaunched.holdSignedOutChanges()
        assertTrue(relaunched.connect("https://api.example.com", "second").isSuccess)
        assertTrue(relaunched.state.value.recoveryRequired)
        assertTrue(relaunched.queue.isEmpty)
        assertEquals(pendingQueue, store.get("queue.recovery"))
        assertTrue(replacement.serverEntries.isEmpty())
    }

    @Test fun unownedLegacyQueueIsNeverSentUsingExistingCredentials() = runTest {
        val store = MemoryStore()
        val old = OfflineQueue(store)
        old.enqueue(QueuedOperation.Create(old.allocateTempId(), NewEntry(1, "Unknown owner", start = now)))
        val originalQueue = store.get("queue")
        val server = FakeApi()
        val repository = repo(api = server, store = store)
        assertTrue(repository.refresh())
        assertTrue(repository.state.value.recoveryRequired)
        assertTrue(repository.queue.isEmpty)
        assertEquals(originalQueue, store.get("queue.recovery"))
        assertTrue(server.serverEntries.isEmpty())
        assertTrue(server.calls.none { it.startsWith("create") })
    }

    @Test fun favoritesAddStartRemove() = runTest {
        val api = FakeApi().apply { serverEntries += entry(1, description = "fav me", projectId = 10) }
        val r = repo(api); r.refresh()
        assertTrue(r.addFavorite(r.state.value.entries.single()).isSuccess)
        val f = r.state.value.favorites.single()
        val started = r.startFavorite(f)
        assertEquals("fav me", started.description); assertEquals(10L, started.projectId)
        assertTrue(r.removeFavorite(f.favoriteId).isSuccess); assertTrue(r.state.value.favorites.isEmpty())
        api.offline = true
        assertTrue(r.addFavorite(r.state.value.entries.first { !it.isRunning }).isFailure)
    }

    @Test fun liveEventsMergeIntoState() = runTest {
        val api = FakeApi().apply { serverEntries += entry(1, description = "a") }
        val r = TimeRepository(MemoryStore(), MemoryCredentialStore(Credentials("http://x", "t")), { _, _ -> api }, backgroundScope, clock = { clockNow }, autoFlush = false)
        r.refresh()
        api.streamEvents = listOf(listOf(entry(1, description = "edited elsewhere"), entry(2, "2026-10-21T09:30:00Z", null, "from web")))
        backgroundScope.launch { r.runLive() }
        runCurrent()
        assertEquals("from web", r.state.value.running?.description)
        assertEquals("edited elsewhere", r.state.value.entries.first { it.id == 1L }.description)
    }

    @Test fun accountSwitchStopsThePreviousLiveStream() = runTest {
        val originalCredentials = Credentials("https://api.example.com", "first")
        val credentials = MemoryCredentialStore(originalCredentials)
        val originalEvents = MutableSharedFlow<List<TimeEntry>>()
        val replacementEvents = MutableSharedFlow<List<TimeEntry>>()
        val original = object : TimeTrackerApi by FakeApi() {
            override fun streamEntries(sinceEpoch: Long) = originalEvents
        }
        val replacementApi = FakeApi().apply { user = user.copy(id = 8) }
        val replacement = object : TimeTrackerApi by replacementApi {
            override fun streamEntries(sinceEpoch: Long) = replacementEvents
        }
        val repository = TimeRepository(
            MemoryStore(), credentials, { _, token -> if (token == "first") original else replacement },
            backgroundScope, clock = { now }, autoFlush = false,
        )
        assertTrue(repository.refresh())
        backgroundScope.launch { repository.runLive() }
        runCurrent()
        assertEquals(1, originalEvents.subscriptionCount.value)

        repository.disconnect()
        assertTrue(repository.connect(originalCredentials.baseUrl, "second").isSuccess)
        runCurrent()
        originalEvents.emit(listOf(entry(5, description = "Previous account")))
        replacementEvents.emit(listOf(entry(8, description = "Current account")))
        runCurrent()

        assertEquals(0, originalEvents.subscriptionCount.value)
        assertEquals(listOf("Current account"), repository.state.value.entries.map { it.description })
    }

    @Test fun liveEventsDeleteEntries() = runTest {
        val api = FakeApi().apply { serverEntries += entry(1) }
        val r = TimeRepository(MemoryStore(), MemoryCredentialStore(Credentials("http://x", "t")), { _, _ -> api }, backgroundScope, clock = { clockNow }, autoFlush = false)
        r.refresh()
        api.streamEvents = listOf(listOf(entry(1).copy(serverDeletedAt = now)))
        backgroundScope.launch { r.runLive() }
        runCurrent()
        assertTrue(r.state.value.entries.isEmpty())
    }
}
