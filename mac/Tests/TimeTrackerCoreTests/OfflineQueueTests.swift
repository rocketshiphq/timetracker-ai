import XCTest
@testable import TimeTrackerCore

/// Records calls and simulates a server that assigns ids.
final class FakeExecutor: QueueExecutor, @unchecked Sendable {
    private let lock = NSLock()
    var log: [String] = []
    var nextId = 9000
    var failOn: Set<String> = []        // op names that throw a transient error
    var rejectOn: Set<String> = []      // op names that throw a permanent error
    var notFoundOnDelete = false
    var onCreate: ((NewEntry) -> Void)?

    private func record(_ s: String) throws {
        lock.lock(); defer { lock.unlock() }
        let name = String(s.split(separator: " ")[0])
        if failOn.contains(name) { throw APIError.network("offline") }
        if rejectOn.contains(name) { throw APIError.http(status: 400, message: "bad") }
        log.append(s)
    }
    func create(_ entry: NewEntry) async throws -> TTTimeEntry {
        try record("create \(entry.description)")
        onCreate?(entry)
        lock.lock(); nextId += 1; let id = nextId; lock.unlock()
        return TTTimeEntry(id: id, workspaceId: entry.workspaceId, start: entry.start, stop: entry.stop, description: entry.description)
    }
    func stop(workspaceId: Int, id: Int, at: Date) async throws -> TTTimeEntry {
        try record("stop \(id)"); return TTTimeEntry(id: id, workspaceId: workspaceId, start: at, stop: at)
    }
    func update(workspaceId: Int, id: Int, patch: EntryPatch) async throws -> TTTimeEntry {
        try record("update \(id) \(patch.description ?? "")"); return TTTimeEntry(id: id, workspaceId: workspaceId, start: Date(), stop: Date())
    }
    func delete(workspaceId: Int, id: Int) async throws {
        if notFoundOnDelete { throw APIError.http(status: 404, message: "gone") }
        try record("delete \(id)")
    }
}

final class OfflineQueueTests: XCTestCase {
    func start(_ q: OfflineQueue, _ desc: String, at s: String = "2026-10-22T08:00:00Z") -> Int {
        let temp = q.allocateTempId()
        q.enqueue(.create(tempId: temp, entry: NewEntry(workspaceId: 100, description: desc, start: date(s))))
        return temp
    }

    func testReplayKeepsOrderAndRemapsTempIds() async {
        let q = OfflineQueue()
        // Offline: start A, stop A, start B, edit B (after B was *replaced* by the server) and delete an existing entry.
        let a = start(q, "A")
        q.enqueue(.stop(id: a, workspaceId: 100, at: date("2026-10-22T09:00:00Z")))
        q.enqueue(.delete(id: 555, workspaceId: 100))
        // Coalescing merges stop into A's create; so force a non-coalescable order with an existing entry update.
        q.enqueue(.update(id: 777, workspaceId: 100, patch: EntryPatch(description: "x")))
        let b = start(q, "B", at: "2026-10-22T09:00:00Z")
        let ex = FakeExecutor()
        let out = await q.replay(using: ex)
        XCTAssertEqual(out, .synced(sent: 4))
        XCTAssertEqual(ex.log, ["create A", "delete 555", "update 777 x", "create B"])
        XCTAssertEqual(q.idMapping[a], 9001); XCTAssertEqual(q.idMapping[b], 9002)
        XCTAssertTrue(q.isEmpty)
    }

    func testOpsAgainstTempIdAreRewrittenAfterCreate() async {
        let q = OfflineQueue()
        let temp = q.allocateTempId()
        // Enqueue a create that cannot be coalesced with the later ops (a different item sits between).
        q.enqueue(.create(tempId: temp, entry: NewEntry(workspaceId: 100, description: "A", start: date("2026-10-22T08:00:00Z"))))
        q.enqueue(.delete(id: 42, workspaceId: 100))
        // Simulate: the create was already in flight (idMap set) when the user edited the entry.
        let ex = FakeExecutor()
        var created: [(Int, Int)] = []
        let first = await q.replay(using: ex, onCreated: { t, e in created.append((t, e.id)) })
        XCTAssertEqual(first, .synced(sent: 2))
        XCTAssertEqual(created.first?.0, temp); XCTAssertEqual(created.first?.1, 9001)
        // Later operation still referencing the temp id resolves through the map.
        q.enqueue(.stop(id: temp, workspaceId: 100, at: date("2026-10-22T09:00:00Z")))
        let second = await q.replay(using: ex)
        XCTAssertEqual(second, .synced(sent: 1))
        XCTAssertEqual(ex.log.last, "stop 9001")
    }

    func testStopAndEditOfUnsentCreateAreCoalesced() {
        let q = OfflineQueue()
        let a = start(q, "A")
        q.enqueue(.update(id: a, workspaceId: 100, patch: EntryPatch(description: "A2", billable: true)))
        q.enqueue(.stop(id: a, workspaceId: 100, at: date("2026-10-22T09:00:00Z")))
        XCTAssertEqual(q.count, 1)
        guard case .create(_, let e) = q.pending[0].op else { return XCTFail() }
        XCTAssertEqual(e.description, "A2"); XCTAssertTrue(e.billable); XCTAssertEqual(e.stop, date("2026-10-22T09:00:00Z"))
    }

    func testStopDuringCreateAffectsOnlyTheChosenTimer() async {
        let q = OfflineQueue()
        let a = start(q, "A")
        let b = start(q, "B")
        let ex = FakeExecutor()
        ex.onCreate = { entry in
            XCTAssertNil(entry.stop)
            if entry.description == "A" {
                q.enqueue(.stop(id: a, workspaceId: 100, at: date("2026-10-22T09:00:00Z")))
            }
        }
        let outcome = await q.replay(using: ex)
        XCTAssertEqual(outcome, .synced(sent: 3))
        XCTAssertEqual(ex.log, ["create A", "create B", "stop 9001"])
        XCTAssertEqual(q.resolve(b), 9002)
    }

    func testDeleteOfUnsentCreateRemovesEverything() {
        let q = OfflineQueue()
        let a = start(q, "A")
        q.enqueue(.delete(id: a, workspaceId: 100))
        XCTAssertTrue(q.isEmpty)
    }

    func testTransientFailureKeepsItemsAndRetrySucceeds() async {
        let q = OfflineQueue()
        q.enqueue(.delete(id: 1, workspaceId: 100)); q.enqueue(.delete(id: 2, workspaceId: 100))
        let ex = FakeExecutor(); ex.failOn = ["delete"]
        let out = await q.replay(using: ex)
        XCTAssertEqual(out, .offline(remaining: 2))
        XCTAssertEqual(q.pending[0].attempts, 1)
        ex.failOn = []
        let again = await q.replay(using: ex)
        XCTAssertEqual(again, .synced(sent: 2)); XCTAssertEqual(ex.log, ["delete 1", "delete 2"])
    }

    func testPermanentFailureBlocksUntilDropped() async {
        let q = OfflineQueue()
        q.enqueue(.update(id: 1, workspaceId: 100, patch: EntryPatch(description: "x"))); q.enqueue(.delete(id: 2, workspaceId: 100))
        let ex = FakeExecutor(); ex.rejectOn = ["update"]
        guard case .failed(_, let remaining) = await q.replay(using: ex) else { return XCTFail() }
        XCTAssertEqual(remaining, 2)
        XCTAssertNotNil(q.lastError)
        q.dropFirst()
        let out = await q.replay(using: ex)
        XCTAssertEqual(out, .synced(sent: 1))
    }

    func testDeleteOfMissingEntryCountsAsDone() async {
        let q = OfflineQueue(); q.enqueue(.delete(id: 1, workspaceId: 100))
        let ex = FakeExecutor(); ex.notFoundOnDelete = true
        let out = await q.replay(using: ex)
        XCTAssertEqual(out, .synced(sent: 1))
    }

    func testPersistenceRoundTrip() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("tt-queue-\(UUID().uuidString)/queue.json")
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        let q = OfflineQueue(fileURL: url)
        let a = start(q, "Persisted")
        q.enqueue(.delete(id: 9, workspaceId: 100))
        let reloaded = OfflineQueue(fileURL: url)
        XCTAssertEqual(reloaded.count, 2)
        XCTAssertEqual(reloaded.pending[0].op, q.pending[0].op)
        XCTAssertEqual(reloaded.allocateTempId(), a - 1)   // counter survives restarts
        _ = await reloaded.replay(using: FakeExecutor())
        XCTAssertTrue(OfflineQueue(fileURL: url).isEmpty)
    }

    func testReplaySkipsCreateWhenItsServerIDWasAlreadySaved() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("tt-queue-\(UUID().uuidString)/queue.json")
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        let queue = OfflineQueue(fileURL: url)
        let tempId = start(queue, "Already recorded")
        var checkpoint = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        checkpoint["idMap"] = [String(tempId): 9001]
        try JSONSerialization.data(withJSONObject: checkpoint).write(to: url)

        let relaunched = OfflineQueue(fileURL: url)
        relaunched.enqueue(.stop(id: tempId, workspaceId: 100, at: date("2026-10-22T09:00:00Z")))
        let executor = FakeExecutor()
        let outcome = await relaunched.replay(using: executor)
        XCTAssertEqual(outcome, .synced(sent: 2))
        XCTAssertEqual(executor.log, ["stop 9001"])
        XCTAssertTrue(OfflineQueue(fileURL: url).isEmpty)
    }

    func testCreateReceiptSurvivesRelaunchAndKeepsLaterStopSeparate() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("tt-queue-\(UUID().uuidString)/queue.json")
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        let queue = OfflineQueue(fileURL: url)
        let tempId = start(queue, "Keep this time")
        let stop = date("2026-10-22T09:00:00Z")
        let transport = MockTransport { _ in throw APIError.network("Response was lost") }
        let client = APIClient(baseURL: URL(string: "https://example.test")!, token: "test", transport: transport)
        let executor = APIQueueExecutor(client: client, replayUserId: 7)
        let lost = await queue.replay(using: executor)
        XCTAssertEqual(lost, .offline(remaining: 1))

        let relaunched = OfflineQueue(fileURL: url)
        XCTAssertTrue(relaunched.enqueue(.stop(id: tempId, workspaceId: 100, at: stop)))
        XCTAssertEqual(relaunched.count, 2)
        let restored = try XCTUnwrap(relaunched.projectedEntries(over: [], userId: 7).first)
        XCTAssertEqual(restored.id, tempId)
        XCTAssertEqual(restored.stop, stop)

        let recorded = TTTimeEntry(id: 9001, workspaceId: 100, start: date("2026-10-22T08:00:00Z"),
                                   description: "Keep this time", userId: 7)
        transport.handler = { _ in (200, try JSONEncoder().encode(recorded)) }
        let result = await relaunched.replay(using: executor)
        XCTAssertEqual(result, .synced(sent: 2))
        XCTAssertEqual(transport.calls.map(\.path), ["/api/v9/workspaces/100/offline-replay/v1",
                                                    "/api/v9/workspaces/100/offline-replay/v1",
                                                    "/api/v9/workspaces/100/time_entries/9001"])
        XCTAssertEqual(transport.calls[0].query, transport.calls[1].query)
        XCTAssertTrue(transport.calls[0].query?.contains("expected_user_id=7") ?? false)
        XCTAssertEqual(transport.calls[0].body, transport.calls[1].body)
        XCTAssertEqual(relaunched.resolve(tempId), 9001)
    }

    func testUnreadableQueueIsPreservedWhenAnEntryCannotBeSaved() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("tt-queue-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: url) }
        let original = Data("incomplete queue file".utf8)
        try original.write(to: url)
        let queue = OfflineQueue(fileURL: url)
        XCTAssertTrue(queue.unreadable)
        XCTAssertFalse(queue.enqueue(.delete(id: 3, workspaceId: 100)))
        XCTAssertEqual(queue.count, 0)
        XCTAssertEqual(try Data(contentsOf: url), original)
    }

    func testReplayHoldsChangesFromAWorkspaceNoLongerInTheSession() async {
        let queue = OfflineQueue()
        queue.enqueue(.stop(id: 3, workspaceId: 100, at: Date()))
        let executor = FakeExecutor()
        let blocked = await queue.replay(using: executor, workspaces: [200])
        guard case .failed(let reason, 1) = blocked else { return XCTFail("Expected a blocked change: \(blocked)") }
        XCTAssertTrue(reason.contains("workspace you can no longer access"))
        XCTAssertTrue(executor.log.isEmpty)
        XCTAssertEqual(queue.pending.first?.op.workspaceId, 100)
        let restored = await queue.replay(using: executor, workspaces: [100, 200])
        XCTAssertEqual(restored, .synced(sent: 1))
        XCTAssertEqual(executor.log, ["stop 3"])
    }

    func testEntrySelectionIsRejectedAfterChangingAccountsEvenIfIdsMatch() {
        let originalAccount = UUID()
        let entry = TTTimeEntry(id: -1, workspaceId: 100, start: Date(), userId: 7)
        let selection = ScopedTimeEntry(entry: entry, account: originalAccount)
        XCTAssertTrue(selection.belongs(to: originalAccount, userId: 7, workspaces: [100]))
        XCTAssertFalse(selection.belongs(to: UUID(), userId: 7, workspaces: [100]))
        XCTAssertFalse(selection.belongs(to: originalAccount, userId: 8, workspaces: [100]))
        XCTAssertFalse(selection.belongs(to: originalAccount, userId: 7, workspaces: [200]))
    }
}
