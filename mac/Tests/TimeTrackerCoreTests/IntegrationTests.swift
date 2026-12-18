import XCTest
@testable import TimeTrackerCore

/// Runs against a live backend and skips cleanly when none is reachable.
///   cd backend && TT_STORE=memory TT_SEED=demo ../.venv/bin/uvicorn app.main:app --port 8765
///   TT_INTEGRATION_BASE=http://127.0.0.1:8765 swift test --filter IntegrationTests     (or scripts/integration-test.sh)
final class IntegrationTests: XCTestCase {
    var base: URL!
    var client: APIClient!
    var workspaceId = 0
    var projectId = 0
    let tag = "TT-IT-\(UUID().uuidString.prefix(8))"
    var created: [Int] = []

    override func setUp() async throws {
        let raw = ProcessInfo.processInfo.environment["TT_INTEGRATION_BASE"] ?? "http://127.0.0.1:8765"
        base = URL(string: raw)!
        let token = ProcessInfo.processInfo.environment["TT_INTEGRATION_TOKEN"] ?? "demo-member-token-000000000000000"
        var health = URLRequest(url: base.appendingPathComponent("healthz")); health.timeoutInterval = 2
        do {
            let (_, resp) = try await URLSession.shared.data(for: health)
            guard (resp as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        } catch { throw XCTSkip("No backend at \(raw) (\(error.localizedDescription)); start it to run integration tests") }
        client = APIClient(baseURL: base, token: token)
        let session = try await client.session()
        workspaceId = session.user.defaultWorkspaceId ?? session.workspaces[0].id
        let projects = try await client.projects()
        projectId = try XCTUnwrap(projects.first { $0.workspaceId == workspaceId && $0.active != false }?.id)
        // Clean up only timers created by earlier runs of these tests.
        for entry in try await client.runningEntries() where entry.description.hasPrefix("TT-IT-") {
            try await client.deleteEntry(workspaceId: entry.workspaceId, id: entry.id)
        }
    }

    override func tearDown() async throws {
        guard client != nil else { return }
        for id in created { try? await client.deleteEntry(workspaceId: workspaceId, id: id) }
    }

    func testSessionAndMetadataDecode() async throws {
        let me = try await client.me()
        XCTAssertFalse(me.displayName.isEmpty)
        _ = try await client.projects(); _ = try await client.clients(); _ = try await client.tags(); _ = try await client.favorites()
        _ = try await client.preferences()
        let status = try await client.reminderStatus()
        XCTAssertNotEqual(status.state, .unknown)
    }

    func testBadTokenIsUnauthorized() async throws {
        let bad = APIClient(baseURL: base, token: "nope")
        do { _ = try await bad.me(); XCTFail("expected failure") } catch { XCTAssertEqual(error as? APIError, .unauthorized) }
    }

    func testScopedCreateReceiptReturnsTheRecordedEntryOnRetry() async throws {
        let session = try await client.session()
        let projectId = try await client.projects().first?.id
        let entry = NewEntry(workspaceId: workspaceId, description: "\(tag) receipt", projectId: projectId,
                             start: Date().addingTimeInterval(-120))
        let operation = UUID()
        let first = try await client.replayCreate(entry, operation: operation, userId: session.user.id)
        created.append(first.id)
        let second = try await client.replayCreate(entry, operation: operation, userId: session.user.id)
        XCTAssertEqual(second.id, first.id)
        let running = try await client.runningEntries()
        XCTAssertEqual(running.filter { $0.description == entry.description }.count, 1)
    }

    func testStartCurrentStopDelete() async throws {
        let start = Date().addingTimeInterval(-120)
        let e = try await client.createEntry(NewEntry(workspaceId: workspaceId, description: "\(tag) timer", projectId: projectId, start: start))
        created.append(e.id)
        XCTAssertTrue(e.isRunning)
        let cur = try await client.currentEntry()
        XCTAssertEqual(cur?.id, e.id)
        // stop in the past (what "Discard idle time" does)
        let stopAt = start.addingTimeInterval(60)
        let stopped = try await client.stopEntry(workspaceId: workspaceId, id: e.id, at: stopAt)
        XCTAssertFalse(stopped.isRunning)
        XCTAssertEqual(stopped.duration, 60)
        let none = try await client.currentEntry()
        XCTAssertNil(none)
        try await client.deleteEntry(workspaceId: workspaceId, id: e.id)
        created.removeAll()
    }

    func testRunningTimersSyncAcrossClientsAndStopIndependently() async throws {
        let a = try await client.createEntry(NewEntry(workspaceId: workspaceId, description: "\(tag) A", projectId: projectId, start: Date().addingTimeInterval(-600)))
        created.append(a.id)
        let otherDevice = APIClient(baseURL: base, token: client.token)
        let b = try await otherDevice.createEntry(NewEntry(workspaceId: workspaceId, description: "\(tag) B", projectId: projectId, start: Date().addingTimeInterval(-300)))
        created.append(b.id)
        let cur = try await client.currentEntry()
        XCTAssertEqual(cur?.id, b.id)
        let both = try await client.runningEntries().filter { $0.description.hasPrefix(tag) }
        XCTAssertEqual(both.map(\.id), [b.id, a.id])
        let stopped = try await otherDevice.stopEntry(workspaceId: workspaceId, id: b.id)
        XCTAssertFalse(stopped.isRunning)
        let remaining = try await client.runningEntries().filter { $0.description.hasPrefix(tag) }
        XCTAssertEqual(remaining.map(\.id), [a.id])
    }

    func testSplitAtChosenMinuteKeepsSecondPartRunningOrStopped() async throws {
        let start = Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970 / 60) * 60 - 1200)
        let cut = start.addingTimeInterval(7 * 60)
        for stop in [nil, Optional(start.addingTimeInterval(1200))] {
            let entry = try await client.createEntry(NewEntry(workspaceId: workspaceId, description: tag, projectId: projectId,
                                                              start: start, stop: stop))
            created.append(entry.id)
            let parts = try await client.splitEntry(workspaceId: workspaceId, id: entry.id, at: cut)
            XCTAssertEqual(parts.count, 2)
            guard parts.count == 2 else { return }
            created.append(parts[1].id)
            XCTAssertEqual(parts[0].id, entry.id)
            XCTAssertEqual(parts[0].stop, cut)
            XCTAssertEqual(parts[1].start, cut)
            XCTAssertEqual(parts[1].stop, stop)
            XCTAssertEqual(parts[1].description, tag)
        }
    }

    func testManualBackdatedEntryUpdateDelete() async throws {
        let start = Calendar.current.date(byAdding: .day, value: -2, to: Date())!.addingTimeInterval(-3600)
        let e = try await client.createEntry(NewEntry(workspaceId: workspaceId, description: "\(tag) manual", projectId: projectId, billable: true, start: start, stop: start.addingTimeInterval(5400)))
        created.append(e.id)
        XCTAssertEqual(e.duration, 5400); XCTAssertTrue(e.billable)
        let updated = try await client.updateEntry(workspaceId: workspaceId, id: e.id, patch: EntryPatch(description: "\(tag) edited", stop: start.addingTimeInterval(3600)))
        XCTAssertEqual(updated.description, "\(tag) edited"); XCTAssertEqual(updated.duration, 3600)
        let changed = try await client.entriesChanged(since: Int(Date().timeIntervalSince1970) - 30)
        XCTAssertTrue(changed.contains { $0.id == e.id })
        try await client.deleteEntry(workspaceId: workspaceId, id: e.id)
        created.removeAll()
        let afterDelete = try await client.entriesChanged(since: Int(Date().timeIntervalSince1970) - 30)
        XCTAssertTrue(afterDelete.first { $0.id == e.id }?.isDeleted ?? true, "deletion should appear in the since feed (or be absent)")
    }

    func testGoalsInvitationsAndStream() async throws {
        do { _ = try await client.goals() }   // decodes (empty or not)
        catch APIError.http(let status, _) where status == 404 { throw XCTSkip("backend predates goals/stream endpoints") }
        _ = try await client.entryInvitations()
        // Live stream: a change made after connecting is pushed within a few seconds.
        let stream = client.streamEntries(since: Int(Date().timeIntervalSince1970) - 1)
        let got = expectation(description: "streamed entry")
        let desc = "\(tag) streamed"
        let listener = Task {
            do { for try await batch in stream where batch.contains(where: { $0.description == desc }) { got.fulfill(); break } } catch {}
        }
        try await Task.sleep(nanoseconds: 500_000_000)
        let e = try await client.createEntry(NewEntry(workspaceId: workspaceId, description: desc, projectId: projectId, start: Date().addingTimeInterval(-60), stop: Date().addingTimeInterval(-30)))
        created.append(e.id)
        await fulfillment(of: [got], timeout: 12)
        listener.cancel()
    }

    /// Two devices edit different fields of one entry while one is offline: both edits survive; same field: last write wins.
    func testPerFieldOfflineMergeAgainstRealServer() async throws {
        let start = Date().addingTimeInterval(-7200)
        let seen = try await client.createEntry(NewEntry(workspaceId: workspaceId, description: "\(tag) merge", projectId: projectId, billable: false, start: start, stop: start.addingTimeInterval(1800)))
        created.append(seen.id)
        // Device B (online) changes billable and description-independent fields on the server.
        _ = try await client.updateEntry(workspaceId: workspaceId, id: seen.id, patch: EntryPatch(billable: true))
        // Device A was offline holding `seen`; its edit form sends description + billable (billable unchanged from its view).
        let q = OfflineQueue()
        q.enqueue(.update(id: seen.id, workspaceId: workspaceId,
                          patch: EntryPatch(description: "\(tag) merge A", billable: false).recordingBase(from: seen)))
        let out = await q.replay(using: APIQueueExecutor(client: client))
        XCTAssertEqual(out, .synced(sent: 1))
        let list = try await client.entries(from: Date().addingTimeInterval(-86400), to: Date().addingTimeInterval(86400))
        let merged = try XCTUnwrap(list.first { $0.id == seen.id })
        XCTAssertEqual(merged.description, "\(tag) merge A", "A's description change applied")
        XCTAssertTrue(merged.billable, "B's billable change kept")
        // Headers report what happened.
        _ = try await client.updateEntry(workspaceId: workspaceId, id: seen.id, patch: EntryPatch(billable: false))   // device B again
        let r = try await client.updateEntryMerged(workspaceId: workspaceId, id: seen.id,
                                                   patch: EntryPatch(description: "\(tag) merge A2", billable: true).recordingBase(from: merged))
        XCTAssertEqual(r.merge.applied, ["description"])
        XCTAssertEqual(r.merge.keptServer, ["billable"])
        // Same field: both changed it, last writer wins.
        _ = try await client.updateEntry(workspaceId: workspaceId, id: seen.id, patch: EntryPatch(description: "\(tag) from B"))
        _ = try await client.updateEntryMerged(workspaceId: workspaceId, id: seen.id, patch: EntryPatch(description: "\(tag) from A").recordingBase(from: r.entry))
        let final = try await client.entries(from: Date().addingTimeInterval(-86400), to: Date().addingTimeInterval(86400)).first { $0.id == seen.id }
        XCTAssertEqual(final?.description, "\(tag) from A")
    }

    func testPreferencesRoundTrip() async throws {
        let before = try await client.preferences()
        let saved = try await client.savePreferences(["idle_minutes": .number(9)])
        XCTAssertEqual(saved["idle_minutes"]?.intValue, 9)
        let after = try await client.preferences()
        XCTAssertEqual(after["idle_minutes"]?.intValue, 9)
        _ = try await client.savePreferences(["idle_minutes": before["idle_minutes"] ?? .number(5)])
    }

    /// Offline start/stop/edit are queued with temp ids, then replayed in order when the server is reachable again.
    func testOfflineQueueReplayAgainstRealServer() async throws {
        let online = FlakyTransport(failing: true)
        let flaky = APIClient(baseURL: base, token: client.token, transport: online)
        let q = OfflineQueue()
        let start = Date().addingTimeInterval(-1800)
        let temp1 = q.allocateTempId()
        q.enqueue(.create(tempId: temp1, entry: NewEntry(workspaceId: workspaceId, description: "\(tag) offline 1", projectId: projectId, start: start, stop: start.addingTimeInterval(600))))
        let temp2 = q.allocateTempId()
        q.enqueue(.create(tempId: temp2, entry: NewEntry(workspaceId: workspaceId, description: "\(tag) offline 2", projectId: projectId, start: start.addingTimeInterval(600))))
        // an update to entry 2 recorded while it still had a temp id after another op blocked coalescing
        q.enqueue(.delete(id: 987654321, workspaceId: workspaceId))        // (missing on server: counts as done)
        q.enqueue(.update(id: temp2, workspaceId: workspaceId, patch: EntryPatch(description: "\(tag) offline 2 edited")))
        // Still offline: nothing is lost, order is kept.
        let first = await q.replay(using: APIQueueExecutor(client: flaky))
        guard case .offline(let remaining) = first else { return XCTFail("expected offline, got \(first)") }
        XCTAssertGreaterThan(remaining, 0)
        // Back online.
        online.failing = false
        let second = await q.replay(using: APIQueueExecutor(client: flaky))
        guard case .synced = second else { return XCTFail("expected synced, got \(second)") }
        XCTAssertTrue(q.isEmpty)
        let id1 = try XCTUnwrap(q.idMapping[temp1]), id2 = try XCTUnwrap(q.idMapping[temp2])
        created += [id1, id2]
        XCTAssertGreaterThan(id1, 0); XCTAssertGreaterThan(id2, 0)
        let cur = try await client.currentEntry()
        XCTAssertEqual(cur?.id, id2)
        XCTAssertEqual(cur?.description, "\(tag) offline 2 edited")
        let list = try await client.entries(from: Date().addingTimeInterval(-86400), to: Date().addingTimeInterval(86400))
        XCTAssertEqual(list.first { $0.id == id1 }?.duration, 600)
    }

    func testScopedCreateRetriesAfterTheServerResponseIsLost() async throws {
        let userId = try await client.session().user.id
        let transport = DropFirstReplayAcknowledgement()
        let scoped = APIClient(baseURL: base, token: client.token, transport: transport)
        let queue = OfflineQueue()
        let tempId = queue.allocateTempId()
        let start = Date().addingTimeInterval(-120)
        let description = "\(tag) receipt"
        queue.enqueue(.create(tempId: tempId, entry: NewEntry(workspaceId: workspaceId, description: description, projectId: projectId, start: start)))
        let executor = APIQueueExecutor(client: scoped, replayUserId: userId)

        let first = await queue.replay(using: executor)
        XCTAssertEqual(first, .offline(remaining: 1))
        let stop = start.addingTimeInterval(60)
        queue.enqueue(.stop(id: tempId, workspaceId: workspaceId, at: stop))
        let second = await queue.replay(using: executor)
        XCTAssertEqual(second, .synced(sent: 2))

        let rows = try await client.entries(from: start.addingTimeInterval(-60), to: Date().addingTimeInterval(60))
            .filter { $0.description == description }
        created += rows.map(\.id)
        XCTAssertEqual(rows.map(\.id), [queue.resolve(tempId)])
        XCTAssertEqual(rows.first?.duration, 60)
    }
}

private actor DropFirstReplayAcknowledgement: HTTPTransport {
    private let upstream = URLSessionTransport()
    private var dropped = false

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let response = try await upstream.send(request)
        if !dropped, request.url?.path.hasSuffix("/offline-replay/v1") == true, response.1.statusCode == 200 {
            dropped = true
            throw APIError.network("The server response was lost")
        }
        return response
    }
}

final class FlakyTransport: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var _failing: Bool
    var failing: Bool { get { lock.lock(); defer { lock.unlock() }; return _failing } set { lock.lock(); _failing = newValue; lock.unlock() } }
    private let inner = URLSessionTransport()
    init(failing: Bool) { _failing = failing }
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        if failing { throw APIError.network("The Internet connection appears to be offline.") }
        return try await inner.send(request)
    }
}
