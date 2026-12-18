package app.timetracker

import app.timetracker.data.*
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Test
import java.time.Instant

class OfflineQueueTest {
    private val t0 = Instant.parse("2026-10-20T09:00:00Z")
    private fun newEntry(d: String = "x", stop: Instant? = null) = NewEntry(1, d, start = t0, stop = stop)

    @Test fun deleteOfUnsentTempRemovesEverything() {
        val q = OfflineQueue()
        val t = q.allocateTempId()
        q.enqueue(QueuedOperation.Create(t, newEntry()))
        q.enqueue(QueuedOperation.Stop(t, 1, t0.plusSeconds(60)))
        q.enqueue(QueuedOperation.Delete(t, 1))
        assertTrue(q.isEmpty)
    }

    @Test fun updateAndStopFoldIntoUnsentCreate() {
        val q = OfflineQueue()
        val t = q.allocateTempId()
        q.enqueue(QueuedOperation.Create(t, newEntry("a")))
        q.enqueue(QueuedOperation.Update(t, 1, EntryPatch(description = "b", projectId = 9, billable = true)))
        q.enqueue(QueuedOperation.Stop(t, 1, t0.plusSeconds(120)))
        assertEquals(1, q.count)
        val c = q.pending.single().op as QueuedOperation.Create
        assertEquals("b", c.entry.description); assertEquals(9L, c.entry.projectId); assertTrue(c.entry.billable)
        assertEquals(t0.plusSeconds(120), c.entry.stop)
    }

    @Test fun consecutiveUpdatesMergeKeepingEarliestBase() {
        val q = OfflineQueue()
        q.enqueue(QueuedOperation.Update(5, 1, EntryPatch(description = "b"), kotlinx.serialization.json.buildJsonObject { put("description", "a") }))
        q.enqueue(QueuedOperation.Update(5, 1, EntryPatch(description = "c", billable = true), kotlinx.serialization.json.buildJsonObject {
            put("description", "b"); put("billable", false)
        }))
        val u = q.pending.single().op as QueuedOperation.Update
        assertEquals("c", u.patch.description)
        assertEquals(JsonPrimitive("a"), u.base!!["description"]) // earliest known server value
        assertEquals(JsonPrimitive(false), u.base!!["billable"])
    }

    @Test fun replayRemapsTempIdsOfAlreadySentCreates() = runTest {
        val api = FakeApi(); val q = OfflineQueue()
        val t = q.allocateTempId()
        q.enqueue(QueuedOperation.Create(t, newEntry("run")))
        val mapped = mutableListOf<Pair<Long, Long>>()
        assertEquals(ReplayOutcome.Synced(1), q.replay(api, 7) { temp, e -> mapped += temp to e.id })
        assertEquals(listOf(t to 1000L), mapped); assertEquals(1000L, q.resolve(t))
        // The UI may still hold the temp id; later operations are remapped instead of folded.
        q.enqueue(QueuedOperation.Update(t, 1, EntryPatch(billable = true)))
        q.enqueue(QueuedOperation.Stop(t, 1, t0.plusSeconds(60)))
        assertEquals(2, q.count)
        assertEquals(ReplayOutcome.Synced(2), q.replay(api, 7))
        assertEquals(listOf("create:run", "update:1000", "stop:1000"), api.calls)
        assertTrue(api.serverEntries.single().billable)
    }

    @Test fun retryAfterLosingCreateResponseUsesTheSameBodyAndKeepsLaterStop() = runTest {
        val store = MemoryStore()
        val initial = OfflineQueue(store)
        val temp = initial.allocateTempId()
        val body = newEntry("Unconfirmed timer")
        val stop = t0.plusSeconds(600)
        initial.enqueue(QueuedOperation.Create(temp, body))
        val server = FakeApi()
        val requests = mutableListOf<Pair<OfflineCreateReceipt?, NewEntry>>()
        var accepted: TimeEntry? = null
        val api = object : TimeTrackerApi by server {
            override suspend fun createEntry(n: NewEntry, receipt: OfflineCreateReceipt?): TimeEntry {
                requests += receipt to n
                accepted?.let { return it }
                accepted = server.createEntry(n, receipt)
                initial.enqueue(QueuedOperation.Stop(temp, 1, stop))
                throw ApiException(ApiException.Kind.NETWORK, message = "Response lost after create")
            }
        }
        assertEquals(ReplayOutcome.Offline(2), initial.replay(api, 7))
        val restarted = OfflineQueue(store)
        assertEquals(ReplayOutcome.Synced(2), restarted.replay(api, 7))
        assertEquals(2, requests.size)
        assertEquals(requests[0], requests[1])
        assertEquals(body, requests[1].second)
        assertEquals(7L, requests[1].first?.expectedUserId)
        assertTrue(requests[1].first?.operationId?.matches(Regex("tmp-[a-f0-9]{32}")) == true)
        assertEquals(stop, server.serverEntries.single().stop)
    }

    @Test fun aCreateIsUnsentWhenTheFrozenRequestCannotBePersisted() = runTest {
        val memory = MemoryStore()
        var failWrites = false
        val store = object : KeyValueStore by memory {
            override fun put(key: String, value: String?) {
                if (failWrites) throw java.io.IOException("No storage")
                memory.put(key, value)
            }
        }
        val q = OfflineQueue(store)
        val temp = q.allocateTempId()
        q.enqueue(QueuedOperation.Create(temp, newEntry()))
        failWrites = true
        val api = FakeApi()
        assertTrue(q.replay(api, 7) is ReplayOutcome.Failed)
        assertTrue(api.calls.isEmpty())
        assertEquals(false, q.pending.single().createSubmitted)
    }

    @Test fun anOlderCreateWithUnknownDeliveryStaysPending() = runTest {
        val store = MemoryStore()
        val first = QueueItem(op = QueuedOperation.Create(-1, newEntry("Possibly sent before upgrade")))
        val item = TTJson.encodeToString(QueueItem.serializer(), first).replace(",\"createSubmitted\":null", "")
        store.put("queue", """{"items":[$item],"nextTempId":-2}""")
        val queue = OfflineQueue(store)
        val server = FakeApi()
        assertTrue(queue.replay(server, 7) is ReplayOutcome.Failed)
        assertTrue(server.calls.isEmpty())
        assertEquals(first, queue.pending.single())
    }

    @Test fun aCreateRejectedForMissingProjectCanBeCorrected() = runTest {
        val queue = OfflineQueue()
        val temp = queue.allocateTempId()
        queue.enqueue(QueuedOperation.Create(temp, newEntry()))
        val server = FakeApi().apply {
            failWith = ApiException(ApiException.Kind.HTTP, 400, "Not recorded. Choose a project and try again.")
        }
        assertTrue(queue.replay(server, 7) is ReplayOutcome.Failed)
        queue.enqueue(QueuedOperation.Update(temp, 1, EntryPatch(projectId = 9)))
        assertEquals(1, queue.count)
        server.failWith = null
        assertEquals(ReplayOutcome.Synced(1), queue.replay(server, 7))
        assertEquals(9L, server.serverEntries.single().projectId)
    }

    @Test fun operationsReplayInOrder() = runTest {
        val api = FakeApi().apply { serverEntries += entry(999) }
        val q = OfflineQueue()
        val t = q.allocateTempId()
        q.enqueue(QueuedOperation.Create(t, newEntry("run")))
        q.enqueue(QueuedOperation.Delete(999, 1))
        assertEquals(ReplayOutcome.Synced(2), q.replay(api, 7))
        assertEquals(listOf("create:run", "delete:999"), api.calls)
    }

    @Test fun offlineKeepsItemsAndReportsTransient() = runTest {
        val api = FakeApi().apply { offline = true }; val q = OfflineQueue()
        q.enqueue(QueuedOperation.Delete(3, 1))
        val out = q.replay(api, 7)
        assertEquals(ReplayOutcome.Offline(1), out)
        assertEquals(1, q.pending.single().attempts)
        assertNotNull(q.lastError)
    }

    @Test fun permanentErrorBlocksAndCanBeDropped() = runTest {
        val api = FakeApi().apply { failWith = ApiException(ApiException.Kind.HTTP, 400, "Fill out the required fields: project") }
        val q = OfflineQueue()
        q.enqueue(QueuedOperation.Update(3, 1, EntryPatch(description = "x")))
        val out = q.replay(api, 7)
        assertTrue(out is ReplayOutcome.Failed)
        assertEquals(1, q.count)
        q.dropFirst(); assertTrue(q.isEmpty)
    }

    @Test fun deleteOfMissingEntryCountsAsDone() = runTest {
        val q = OfflineQueue(); q.enqueue(QueuedOperation.Delete(404, 1))
        assertEquals(ReplayOutcome.Synced(1), q.replay(FakeApi(), 7))
    }

    @Test fun updateSendsBase() = runTest {
        val api = FakeApi().apply { serverEntries += entry(50, description = "old") }
        val q = OfflineQueue()
        q.enqueue(QueuedOperation.Update(50, 1, EntryPatch(description = "new"), baseFor(entry(50, description = "old"), EntryPatch(description = "new"))))
        q.replay(api, 7)
        assertEquals(JsonPrimitive("old"), api.updateBases.single()!!["description"])
        assertEquals("new", api.serverEntries.single().description)
    }

    @Test fun persistsAcrossInstances() {
        val store = MemoryStore()
        val q1 = OfflineQueue(store)
        val t = q1.allocateTempId()
        q1.enqueue(QueuedOperation.Create(t, newEntry("persist")))
        val q2 = OfflineQueue(store)
        assertEquals(1, q2.count)
        assertTrue(q2.allocateTempId() < t) // temp ids keep counting down
    }

    @Test fun baseForOnlyCoversChangedFields() {
        val e = entry(1, description = "d", projectId = 4)
        val b = baseFor(e, EntryPatch(clearProject = true, billable = true))
        assertEquals(setOf("project_id", "billable"), b.keys)
        assertEquals(JsonPrimitive(4L), b["project_id"])
    }
}
