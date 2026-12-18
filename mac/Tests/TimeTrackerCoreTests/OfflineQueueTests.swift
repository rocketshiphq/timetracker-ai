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

    func testSharedQueuesKeepBothReservationsAndAStopWrittenDuringReplay() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("tt-shared-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        let url = folder.appendingPathComponent("queue.json")
        let app = OfflineQueue(fileURL: url, shared: true)
        let widget = OfflineQueue(fileURL: url, shared: true)
        let first = try XCTUnwrap(app.reserveTempId())
        let second = try XCTUnwrap(widget.reserveTempId())
        XCTAssertNotEqual(first, second)
        let now = date("2026-10-22T08:00:00Z")
        XCTAssertTrue(app.saveOperations([.create(tempId: first, entry: NewEntry(workspaceId: 100, description: "App", start: now))]))
        XCTAssertTrue(widget.saveOperations([.create(tempId: second, entry: NewEntry(workspaceId: 100, description: "Widget", start: now))]))
        XCTAssertEqual(app.count, 2)

        let executor = FakeExecutor()
        executor.onCreate = { entry in
            if entry.description == "App" {
                XCTAssertNil(entry.stop)
                XCTAssertTrue(widget.saveOperations([.stop(id: first, workspaceId: 100, at: now.addingTimeInterval(60))]))
            }
        }
        let outcome = await app.replay(using: executor)
        XCTAssertEqual(outcome, .synced(sent: 3))
        XCTAssertEqual(executor.log, ["create App", "create Widget", "stop 9001"])
        XCTAssertEqual(widget.resolve(first), 9001)
        let alreadyReplayed = await widget.replay(using: executor)
        XCTAssertEqual(alreadyReplayed, .empty)
    }

    func testSharedCreateWithAnUnwrittenAcknowledgementIsNeverResent() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("tt-checkpoint-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        let url = folder.appendingPathComponent("queue.json")
        let saved = folder.appendingPathComponent("before-checkpoint.json")
        let queue = OfflineQueue(fileURL: url, shared: true)
        let tempId = try XCTUnwrap(queue.reserveTempId())
        XCTAssertTrue(queue.saveOperations([.create(tempId: tempId, entry: NewEntry(workspaceId: 100, description: "Once", start: Date()))]))
        let executor = FakeExecutor()
        executor.onCreate = { _ in
            do {
                try FileManager.default.moveItem(at: url, to: saved)
                try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false)
            } catch {
                XCTFail("Could not simulate the checkpoint failure: \(error)")
            }
        }
        guard case .failed = await queue.replay(using: executor) else { return XCTFail("checkpoint should fail") }
        try FileManager.default.removeItem(at: url)
        try FileManager.default.moveItem(at: saved, to: url)

        let otherProcess = OfflineQueue(fileURL: url, shared: true)
        guard case .failed = await otherProcess.replay(using: executor) else { return XCTFail("create outcome is unknown to this process") }
        let recovered = await queue.replay(using: executor)
        XCTAssertEqual(recovered, .synced(sent: 1))
        XCTAssertEqual(executor.log, ["create Once"])
        XCTAssertEqual(otherProcess.resolve(tempId), 9001)
    }

    func testSharedTimerCommandPreventsAConcurrentConnectionChange() async {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("tt-command-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        let url = folder.appendingPathComponent("queue.json")
        let widget = OfflineQueue(fileURL: url, shared: true)
        let app = OfflineQueue(fileURL: url, shared: true)
        let switchedDuring = await widget.withTimerCommand {
            app.changeConnection(keepingQueue: false) { XCTFail("credentials changed during a widget action"); return true }
        }
        XCTAssertEqual(switchedDuring, false)
        XCTAssertTrue(app.changeConnection(keepingQueue: false) { true })
    }

    func testSharedCreateWithoutSubmissionMetadataCannotBeRetriedWithANewReceipt() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("tt-legacy-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let url = folder.appendingPathComponent("queue.json")
        let item = QueueItem(op: .create(tempId: -1, entry: NewEntry(workspaceId: 100, description: "Legacy", start: Date())))
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .secondsSince1970
        let items = try JSONSerialization.jsonObject(with: encoder.encode([item]))
        let rawQueue = try JSONSerialization.data(withJSONObject: ["items": items, "idMap": [:], "nextTempId": -2])
        try rawQueue.write(to: url)
        let queue = OfflineQueue(fileURL: url, shared: true)
        let api = APIClient(baseURL: URL(string: "https://x.test")!, token: "test-token", transport: MockTransport { _ in
            XCTFail("A legacy create may already have reached the server.")
            return (500, Data())
        })
        guard case .failed = await queue.replay(using: APIQueueExecutor(client: api, replayUserId: 1)) else {
            return XCTFail("The create must remain pending for review.")
        }
        XCTAssertEqual(try Data(contentsOf: url), rawQueue)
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

    func testReplacingTimerCommitsBothOperationsOrNeither() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("tt-batch-\(UUID().uuidString)/queue.json")
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        let now = date("2026-10-22T09:00:00Z")
        let queue = OfflineQueue(fileURL: url)
        let next = NewEntry(workspaceId: 100, description: "New", projectId: 3, start: now)
        let batch: [QueuedOperation] = [.stop(id: 15, workspaceId: 100, at: now),
                                        .create(tempId: queue.allocateTempId(), entry: next)]
        XCTAssertTrue(queue.enqueue(batch, now: now))
        XCTAssertEqual(OfflineQueue(fileURL: url).pending.map(\.op), batch)

        let corrupt = Data("invalid queue".utf8)
        try corrupt.write(to: url)
        let unavailable = OfflineQueue(fileURL: url)
        XCTAssertFalse(unavailable.enqueue(batch, now: now))
        XCTAssertTrue(unavailable.isEmpty)
        XCTAssertEqual(try Data(contentsOf: url), corrupt)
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

    func testProjectAssignmentRepairsRejectedCreateAfterRelaunch() async throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("tt-queue-\(UUID().uuidString)/queue.json")
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        let queue = OfflineQueue(fileURL: url)
        let tempId = start(queue, "Keep this time")
        let operation = try XCTUnwrap(queue.pending.first?.id)
        let transport = MockTransport { _ in
            (400, try JSONEncoder().encode("Not recorded. Choose a project and try again."))
        }
        let client = APIClient(baseURL: URL(string: "https://example.test")!, token: "test", transport: transport)
        let executor = APIQueueExecutor(client: client, replayUserId: 7)
        let rejected = await queue.replay(using: executor)
        guard case .failed(_, 1) = rejected else { return XCTFail("Expected project rejection: \(rejected)") }

        let relaunched = OfflineQueue(fileURL: url)
        let stop = date("2026-10-22T09:00:00Z")
        XCTAssertTrue(relaunched.enqueue(.stop(id: tempId, workspaceId: 100, at: stop)))
        XCTAssertTrue(relaunched.enqueue(.update(id: tempId, workspaceId: 100, patch: EntryPatch(
            description: "Edited", projectId: 3
        ))))
        XCTAssertEqual(relaunched.count, 3)
        let recorded = TTTimeEntry(id: 9001, workspaceId: 100, projectId: 3, start: date("2026-10-22T08:00:00Z"),
                                   description: "Edited", userId: 7)
        transport.handler = { request in
            if request.httpMethod == "POST" {
                let checkpoint = OfflineQueue(fileURL: url)
                XCTAssertEqual(checkpoint.pending.first?.id, operation)
                XCTAssertTrue(checkpoint.pending.first?.createSubmitted == true)
                let data = try XCTUnwrap(request.httpBody)
                let body = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
                XCTAssertEqual(body["project_id"] as? Int, 3)
                XCTAssertEqual(body["description"] as? String, "Edited")
            }
            return (200, try JSONEncoder().encode(recorded))
        }
        let synced = await relaunched.replay(using: executor, workspaces: [100])
        XCTAssertEqual(synced, .synced(sent: 3))
        XCTAssertEqual(transport.calls.map(\.method), ["POST", "POST", "PUT", "PUT"])
        XCTAssertEqual(transport.calls[0].query, transport.calls[1].query)
        XCTAssertEqual(transport.calls.suffix(2).map(\.path), Array(repeating: "/api/v9/workspaces/100/time_entries/9001", count: 2))
        XCTAssertEqual(relaunched.resolve(tempId), 9001)
    }

    func testRejectedCompletedCreateIncludesRequiredFieldsFromProjectAssignment() async throws {
        let queue = OfflineQueue()
        let tempId = queue.allocateTempId()
        let start = date("2026-10-22T08:00:00Z")
        let stop = date("2026-10-22T09:00:00Z")
        queue.enqueue(.create(tempId: tempId, entry: NewEntry(workspaceId: 100, start: start, stop: stop)))

        let transport = MockTransport { request in
            let data = try XCTUnwrap(request.httpBody)
            let body = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            guard body["project_id"] as? Int == 3 else {
                return (400, try JSONEncoder().encode("Not recorded. Choose a project and try again."))
            }
            guard body["description"] as? String == "Report", body["tag_ids"] as? [Int] == [5] else {
                return (400, try JSONEncoder().encode("Fill out the required fields: Description, Tags"))
            }
            let recorded = TTTimeEntry(id: 9001, workspaceId: 100, projectId: 3, start: start, stop: stop,
                                       description: "Report", tagIds: [5], userId: 7)
            return (200, try JSONEncoder().encode(recorded))
        }
        let client = APIClient(baseURL: URL(string: "https://example.test")!, token: "test", transport: transport)
        let executor = APIQueueExecutor(client: client, replayUserId: 7)
        let rejected = await queue.replay(using: executor)
        guard case .failed(_, 1) = rejected else { return XCTFail("Expected project rejection: \(rejected)") }

        queue.enqueue(.update(id: tempId, workspaceId: 100, patch: EntryPatch(
            description: "Report", projectId: 3, tagIds: [5]
        )))
        let synced = await queue.replay(using: executor)
        XCTAssertEqual(synced, .synced(sent: 2))
        XCTAssertEqual(transport.calls.map(\.method), ["POST", "POST", "PUT"])
        XCTAssertEqual(transport.calls[0].query, transport.calls[1].query)
        XCTAssertEqual(queue.resolve(tempId), 9001)
    }

    func testSeparateProjectAndDescriptionEditsRepairRejectedCreateInEitherOrder() async throws {
        for projectFirst in [false, true] {
            let queue = OfflineQueue()
            let tempId = queue.allocateTempId()
            let start = date("2026-10-22T08:00:00Z")
            let stop = date("2026-10-22T09:00:00Z")
            queue.enqueue(.create(tempId: tempId, entry: NewEntry(workspaceId: 100, start: start, stop: stop)))

            let transport = MockTransport { request in
                let data = try XCTUnwrap(request.httpBody)
                let body = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
                if request.httpMethod == "POST" {
                    guard body["project_id"] as? Int == 3 else {
                        return (400, try JSONEncoder().encode("Not recorded. Choose a project and try again."))
                    }
                    guard body["description"] as? String == "Report" else {
                        return (400, try JSONEncoder().encode("Fill out the required fields: Description"))
                    }
                } else {
                    XCTAssertEqual(body["description"] as? String ?? "Report", "Report")
                    XCTAssertEqual(body["project_id"] as? Int ?? 3, 3)
                }
                let recorded = TTTimeEntry(id: 9001, workspaceId: 100, projectId: 3, start: start, stop: stop,
                                           description: "Report", userId: 7)
                return (200, try JSONEncoder().encode(recorded))
            }
            let client = APIClient(baseURL: URL(string: "https://example.test")!, token: "test", transport: transport)
            let executor = APIQueueExecutor(client: client, replayUserId: 7)
            let rejected = await queue.replay(using: executor)
            guard case .failed(_, 1) = rejected else { return XCTFail("Expected project rejection: \(rejected)") }

            let assignProject = QueuedOperation.update(id: tempId, workspaceId: 100, patch: EntryPatch(projectId: 3))
            let addDescription = QueuedOperation.update(id: tempId, workspaceId: 100, patch: EntryPatch(description: "Report"))
            queue.enqueue(projectFirst ? assignProject : addDescription)
            if projectFirst {
                let rejectedAgain = await queue.replay(using: executor)
                XCTAssertEqual(rejectedAgain, .failed(message: "Server error 400: Fill out the required fields: Description", remaining: 2))
                XCTAssertEqual(transport.calls.count, 2)
            }
            queue.enqueue(projectFirst ? addDescription : assignProject)
            let synced = await queue.replay(using: executor)
            XCTAssertEqual(synced, .synced(sent: 3))
            XCTAssertEqual(queue.resolve(tempId), 9001)
            let creates = transport.calls.filter { $0.method == "POST" }
            XCTAssertEqual(creates.count, projectFirst ? 3 : 2)
            XCTAssertTrue(creates.allSatisfy { $0.query == creates.first?.query })
        }
    }

    func testProjectAssignmentKeepsOriginalPayloadUntilDefinitiveRejection() async throws {
        let queue = OfflineQueue()
        let tempId = start(queue, "Historical")
        let transport = MockTransport { _ in throw APIError.network("Response was lost") }
        let client = APIClient(baseURL: URL(string: "https://example.test")!, token: "test", transport: transport)
        let executor = APIQueueExecutor(client: client, replayUserId: 7)
        let lost = await queue.replay(using: executor)
        XCTAssertEqual(lost, .offline(remaining: 1))

        XCTAssertTrue(queue.enqueue(.update(id: tempId, workspaceId: 100, patch: EntryPatch(projectId: 3))))
        let recorded = TTTimeEntry(id: 9001, workspaceId: 100, projectId: 3, start: date("2026-10-22T08:00:00Z"), userId: 7)
        let originalBody = transport.calls[0].body
        transport.handler = { request in
            if request.httpMethod == "POST", request.httpBody == originalBody {
                return (400, try JSONEncoder().encode("Not recorded. Choose a project and try again."))
            }
            return (200, try JSONEncoder().encode(recorded))
        }
        let synced = await queue.replay(using: executor)
        XCTAssertEqual(synced, .synced(sent: 2))
        XCTAssertEqual(transport.calls.map(\.method), ["POST", "POST", "POST", "PUT"])
        XCTAssertEqual(transport.calls[0].body, transport.calls[1].body)
        XCTAssertNotEqual(transport.calls[1].body, transport.calls[2].body)
        XCTAssertEqual(transport.calls[0].query, transport.calls[2].query)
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
