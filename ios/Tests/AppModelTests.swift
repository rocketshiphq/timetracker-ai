import XCTest
import TimeTrackerCore
@testable import TimeTracker

@MainActor
final class AppModelTests: XCTestCase {
    func testConnectValidatesTokenAndLoadsData() async throws {
        let server = FakeServer()
        server.seed(id: 1, start: "2026-10-21T09:00:00Z", stop: "2026-10-21T10:00:00Z", desc: "Yesterday")
        let m = makeModel(server: server, signedIn: false)
        XCTAssertFalse(m.isConnected)
        try await m.connect(baseURL: URL(string: "https://api.example.com")!, token: "tok")
        XCTAssertTrue(m.isConnected)
        XCTAssertEqual(m.user?.displayName, "Demo Member")
        XCTAssertEqual(m.workspaceId, 100)
        XCTAssertEqual(m.projects.map(\.name), ["Website"])
        XCTAssertEqual(m.clients.map(\.name), ["Acme"])
        XCTAssertEqual(m.entries.map(\.description), ["Yesterday"])
        XCTAssertEqual(m.syncState, .synced)
        XCTAssertEqual(m.credentialStore.load()?.token, "tok")
    }

    func testRejectedTokenDoesNotConnect() async {
        let server = FakeServer(); server.rejectToken = true
        let m = makeModel(server: server, signedIn: false)
        do { try await m.connect(baseURL: URL(string: "https://api.example.com")!, token: "bad"); XCTFail("should throw") }
        catch { XCTAssertEqual(error as? APIError, .unauthorized) }
        XCTAssertFalse(m.isConnected)
        XCTAssertNil(m.credentialStore.load())
    }

    func testStartAndStopOnlineReachServer() async throws {
        let server = FakeServer()
        let m = makeModel(server: server)
        await m.refresh()
        m.startTimer(EntryDraft(description: "Writing", projectId: 7, tagIds: [3], billable: true))
        XCTAssertEqual(m.running?.description, "Writing")      // optimistic
        await m.refresh()
        XCTAssertEqual(server.callsMatching("POST", "/api/v9/workspaces/100/time_entries").count, 1)
        XCTAssertTrue(m.running.map { $0.id > 0 } ?? false)    // temp id replaced by the server id
        XCTAssertEqual(m.pendingCount, 0)
        m.stopTimer()
        XCTAssertNil(m.running)
        await m.refresh()
        XCTAssertEqual(server.entries.count, 1)
        XCTAssertNotNil(server.entries[0]["stop"])
        XCTAssertNil(m.running)
    }

    func testOfflineStartStopQueuesThenReplaysInOrder() async throws {
        let server = FakeServer()
        let m = makeModel(server: server)
        await m.refresh()
        server.online = false
        m.startTimer(EntryDraft(description: "Offline work", projectId: 7))
        m.stopTimer()
        m.createEntry(NewEntry(workspaceId: 100, description: "Back-dated", start: date("2026-10-21T08:00:00Z"), stop: date("2026-10-21T09:00:00Z")))
        await m.refresh()
        XCTAssertEqual(m.syncState, .offline)
        XCTAssertEqual(m.pendingCount, 2)  // start+stop coalesce into one create
        XCTAssertEqual(m.entries.count, 2)
        XCTAssertTrue(m.entries.allSatisfy(\.isLocalOnly))
        XCTAssertNil(m.running)

        server.online = true
        await m.refresh()
        XCTAssertEqual(m.syncState, .synced)
        XCTAssertEqual(m.pendingCount, 0)
        XCTAssertEqual(Set(server.entries.compactMap { $0["description"] as? String }), ["Offline work", "Back-dated"])
        XCTAssertTrue(m.entries.allSatisfy { !$0.isLocalOnly })
        XCTAssertEqual(m.entries.count, 2)
    }

    func testOfflineEditSendsBaseWithOriginalValues() async throws {
        let server = FakeServer()
        server.seed(id: 11, start: "2026-10-21T09:00:00Z", stop: "2026-10-21T10:00:00Z", desc: "Original")
        let m = makeModel(server: server)
        await m.refresh()
        let e = try XCTUnwrap(m.entries.first)
        server.online = false
        m.updateEntry(e, patch: EntryPatch(description: "Edited", billable: true))
        XCTAssertEqual(m.entries.first?.description, "Edited")
        m.updateEntry(m.entries[0], patch: EntryPatch(description: "Edited twice"))   // merges, keeps the first base
        XCTAssertEqual(m.pendingCount, 1)
        server.online = true
        await m.refresh()
        let put = try XCTUnwrap(server.callsMatching("PUT", "/api/v9/workspaces/100/time_entries/11").first)
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(put.body.utf8)) as? [String: Any])
        XCTAssertEqual(body["description"] as? String, "Edited twice")
        let base = try XCTUnwrap(body["_base"] as? [String: Any])
        XCTAssertEqual(base["description"] as? String, "Original")
        XCTAssertEqual(base["billable"] as? Bool, false)
        XCTAssertNil(base["project_id"])
    }

    func testDeleteIsQueuedAndAppliedLocally() async throws {
        let server = FakeServer()
        server.seed(id: 12, start: "2026-10-21T09:00:00Z", stop: "2026-10-21T10:00:00Z", desc: "Gone")
        let m = makeModel(server: server)
        await m.refresh()
        server.online = false
        m.deleteEntry(m.entries[0])
        XCTAssertTrue(m.entries.isEmpty)
        server.online = true
        await m.refresh()
        XCTAssertTrue(server.entries.isEmpty)
    }

    func testRemoteChangesMergeAndDeletionsRemove() async throws {
        let server = FakeServer()
        server.seed(id: 20, start: "2026-10-21T09:00:00Z", stop: "2026-10-21T10:00:00Z", desc: "A")
        let m = makeModel(server: server)
        await m.refresh()
        var changed = entry(20, "2026-10-21T09:00:00Z", "2026-10-21T10:00:00Z", desc: "A renamed")
        let new = entry(21, "2026-10-22T09:00:00Z", nil, desc: "Started elsewhere")
        m.applyRemote([changed, new])
        XCTAssertEqual(m.entries.map(\.description), ["Started elsewhere", "A renamed"])
        XCTAssertEqual(m.running?.id, 21)
        changed.serverDeletedAt = date("2026-10-22T10:00:00Z")
        m.applyRemote([changed])
        XCTAssertEqual(m.entries.map(\.id), [21])
    }

    func testBlockedQueueCanBeDiscarded() async throws {
        let server = FakeServer()
        server.seed(id: 30, start: "2026-10-21T09:00:00Z", stop: "2026-10-21T10:00:00Z", desc: "X")
        let m = makeModel(server: server)
        await m.refresh()
        let e = m.entries[0]
        server.entries.removeAll()                               // deleted on the server meanwhile -> PUT 404
        m.updateEntry(e, patch: EntryPatch(description: "Y"))
        await m.refresh()
        guard case .failed = m.syncState else { return XCTFail("expected failed, got \(m.syncState)") }
        XCTAssertTrue(m.hasBlockedQueue)
        m.discardBlockedChange()
        await m.refresh()
        XCTAssertEqual(m.pendingCount, 0)
        XCTAssertEqual(m.syncState, .synced)
    }

    func testContinueCopiesProjectTagsAndBillable() async throws {
        let server = FakeServer()
        server.seed(id: 40, start: "2026-10-21T09:00:00Z", stop: "2026-10-21T10:00:00Z", desc: "Report")
        let m = makeModel(server: server)
        await m.refresh()
        server.online = false
        m.continueEntry(m.entries[0])
        XCTAssertEqual(m.running?.description, "Report")
        XCTAssertEqual(m.running?.projectId, 7)
    }

    func testLeaveReminderIsScheduledWhenDueAndClearedWhenOk() async throws {
        let server = FakeServer()
        let now = Date()
        server.reminder = ["state": "due", "date": "2026-10-21", "hours": 3.0,
                           "deadline": TTDate.format(now.addingTimeInterval(7200)), "deadline_label": "12 PM CET"]
        let n = NoNotifications()
        let m = makeModel(server: server, notifier: n)
        await m.refresh()
        XCTAssertEqual(n.leave.count, 2)
        await m.refresh()                       // not duplicated
        XCTAssertEqual(n.leave.count, 2)
        server.reminder = ["state": "ok"]
        await m.refresh()
        XCTAssertTrue(n.leave.isEmpty)
    }

    func testDisconnectClearsEverything() async throws {
        let server = FakeServer()
        server.seed(id: 50, start: "2026-10-21T09:00:00Z", stop: "2026-10-21T10:00:00Z", desc: "X")
        let m = makeModel(server: server)
        await m.refresh()
        m.disconnect()
        XCTAssertFalse(m.isConnected)
        XCTAssertTrue(m.entries.isEmpty)
        XCTAssertNil(m.credentialStore.load())
        XCTAssertEqual(SharedStore.load(defaults: m.defaults).connected, false)
    }
}

final class TimerActionsStandaloneTests: XCTestCase {
    func testStopFromWidgetUpdatesSnapshotAndReplaysQueue() async throws {
        let server = FakeServer()
        server.seed(id: 60, start: "2026-10-22T09:00:00Z", stop: nil, desc: "Live")
        let defaults = UserDefaults(suiteName: "tt.tests.intent.\(UUID().uuidString)")!
        var snap = TimerSnapshot(); snap.connected = true
        snap.running = .init(id: 60, workspaceId: 100, description: "Live", projectName: nil, projectColor: nil, start: date("2026-10-22T09:00:00Z"))
        SharedStore.save(snap, defaults: defaults)
        let creds = InMemoryCredentialStore(Credentials(baseURL: URL(string: "https://api.example.com")!, token: "tok"))
        let queue = OfflineQueue()
        await TimerActions.performStandalone(.stop, store: creds, now: date("2026-10-22T10:00:00Z"), transport: server, queue: queue, defaults: defaults)
        XCTAssertNil(SharedStore.load(defaults: defaults).running)
        XCTAssertTrue(queue.isEmpty)
        XCTAssertEqual(server.callsMatching("PUT", "/api/v9/workspaces/100/time_entries/60").count, 1)
    }

    func testOfflineStopStaysQueuedForTheApp() async throws {
        let server = FakeServer(); server.online = false
        let defaults = UserDefaults(suiteName: "tt.tests.intent2.\(UUID().uuidString)")!
        var snap = TimerSnapshot(); snap.connected = true
        snap.running = .init(id: 61, workspaceId: 100, description: "Live", projectName: nil, projectColor: nil, start: Date().addingTimeInterval(-600))
        SharedStore.save(snap, defaults: defaults)
        let creds = InMemoryCredentialStore(Credentials(baseURL: URL(string: "https://api.example.com")!, token: "tok"))
        let queue = OfflineQueue()
        await TimerActions.performStandalone(.stop, store: creds, now: Date(), transport: server, queue: queue, defaults: defaults)
        XCTAssertNil(SharedStore.load(defaults: defaults).running)
        XCTAssertEqual(queue.count, 1)
    }

    func testStartLastCreatesRunningEntry() async throws {
        let server = FakeServer()
        let defaults = UserDefaults(suiteName: "tt.tests.intent3.\(UUID().uuidString)")!
        var snap = TimerSnapshot(); snap.connected = true
        snap.last = .init(workspaceId: 100, description: "Docs", projectId: 7, projectName: "Website", projectColor: nil, tagIds: [], billable: false)
        SharedStore.save(snap, defaults: defaults)
        let creds = InMemoryCredentialStore(Credentials(baseURL: URL(string: "https://api.example.com")!, token: "tok"))
        await TimerActions.performStandalone(.startLast, store: creds, now: Date(), transport: server, queue: OfflineQueue(), defaults: defaults)
        let after = SharedStore.load(defaults: defaults)
        XCTAssertEqual(after.running?.description, "Docs")
        XCTAssertGreaterThan(after.running?.id ?? 0, 0)         // temp id swapped for the server id
        XCTAssertEqual(server.entries.count, 1)
    }
}
