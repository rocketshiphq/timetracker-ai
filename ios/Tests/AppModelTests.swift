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
        XCTAssertEqual(server.callsMatching("POST", "/api/v9/workspaces/100/offline-replay/v1").count, 1)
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
        m.createEntry(NewEntry(workspaceId: 100, description: "Back-dated", projectId: 7, start: date("2026-10-21T08:00:00Z"), stop: date("2026-10-21T09:00:00Z")))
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

    func testShortcutUsesMostRecentEntryAndKeepsMissingProjectAsDraft() async {
        let server = FakeServer()
        server.seed(id: 70, start: "2026-10-21T08:00:00Z", stop: "2026-10-21T09:00:00Z", desc: "Assigned")
        server.seed(id: 71, start: "2026-10-21T09:00:00Z", stop: "2026-10-21T10:00:00Z", desc: "Historical", project: nil)
        let model = makeModel(server: server)
        await model.refresh()

        let result = await model.performTimerCommand(.startLast)
        XCTAssertEqual(result, .projectRequired)
        XCTAssertEqual(model.timerDraft.description, "Historical")
        XCTAssertTrue(model.choosingTimerProject)
        XCTAssertNil(model.running)
        XCTAssertTrue(model.queue.isEmpty)
        XCTAssertTrue(server.callsMatching("POST", "/api/v9/workspaces/100/time_entries").isEmpty)
        XCTAssertEqual(Set(model.entries.map(\.id)), [70, 71])
    }

    func testForeignWorkspaceProjectDoesNotReplaceCurrentTimer() async {
        let server = FakeServer()
        server.projectWorkspaceId = 200
        server.seed(id: 73, start: "2026-10-22T09:00:00Z", stop: nil, desc: "Keep running")
        let model = makeModel(server: server)
        await model.refresh()
        XCTAssertTrue(model.recordingProjects(in: 100).isEmpty)
        XCTAssertEqual(model.recordingProjects(in: 200).map(\.id), [7])
        let draft = EntryDraft(description: "Another workspace", projectId: 7)
        XCTAssertNil(model.startTimer(draft))
        XCTAssertEqual(model.timerDraft, draft)
        XCTAssertTrue(model.choosingTimerProject)
        XCTAssertFalse(model.createEntry(NewEntry(workspaceId: 100, projectId: 7, start: Date())))
        XCTAssertEqual(model.running?.id, 73)
        XCTAssertTrue(model.queue.isEmpty)
    }

    func testMissingProjectLeavesRunningTimerAndHistoricalEntryEditable() async throws {
        let server = FakeServer()
        server.seed(id: 72, start: "2026-10-21T09:00:00Z", stop: "2026-10-21T10:00:00Z", desc: "Historical", project: nil)
        server.seed(id: 73, start: "2026-10-22T09:00:00Z", stop: nil, desc: "Keep running")
        let model = makeModel(server: server)
        await model.refresh()
        let historical = try XCTUnwrap(model.entries.first(where: { $0.id == 72 }))

        model.continueEntry(historical)
        XCTAssertEqual(model.running?.id, 73)
        XCTAssertEqual(model.timerDraft.description, "Historical")
        XCTAssertTrue(model.queue.isEmpty)

        XCTAssertTrue(model.updateEntry(historical, patch: EntryPatch(description: "Corrected")))
        await model.refresh()
        XCTAssertEqual(model.entries.first(where: { $0.id == 72 })?.description, "Corrected")
        XCTAssertNil(model.entries.first(where: { $0.id == 72 })?.projectId)
        XCTAssertEqual(model.running?.id, 73)
    }

    func testPendingLegacyCreateCanBeAssignedAProjectAndSynced() async throws {
        let server = FakeServer()
        let model = makeModel(server: server)
        await model.refresh()
        let temp = model.queue.allocateTempId()
        XCTAssertTrue(model.queue.enqueue(.create(tempId: temp, entry: NewEntry(workspaceId: 100,
            description: "Saved before projects were required", start: date("2026-10-21T09:00:00Z"),
            stop: date("2026-10-21T10:00:00Z")))))

        await model.refresh()
        XCTAssertTrue(model.hasBlockedQueue)
        XCTAssertEqual(model.pendingCount, 1)
        XCTAssertTrue(server.entries.isEmpty)
        let legacy = try XCTUnwrap(model.entries.first(where: { $0.id == temp }))
        XCTAssertTrue(model.updateEntry(legacy, patch: EntryPatch(projectId: 7)))

        await model.refresh()
        XCTAssertEqual(model.pendingCount, 0)
        XCTAssertEqual(server.entries.count, 1)
        XCTAssertEqual(model.entries.first?.projectId, 7)
        XCTAssertEqual(model.entries.first?.description, legacy.description)
        XCTAssertEqual(model.entries.first?.start, legacy.start)
        XCTAssertEqual(model.entries.first?.stop, legacy.stop)
    }

    func testShortcutReportsPendingAndBlockedSync() async {
        let server = FakeServer()
        server.seed(id: 74, start: "2026-10-21T09:00:00Z", stop: "2026-10-21T10:00:00Z", desc: "Previous work")
        let model = makeModel(server: server)
        await model.refresh()

        server.online = false
        let queued = await model.performTimerCommand(.startLast)
        XCTAssertEqual(queued, .pending)
        XCTAssertEqual(model.pendingCount, 1)
        let alreadyRunning = await model.performTimerCommand(.startLast)
        XCTAssertEqual(alreadyRunning, .alreadyRunning)

        server.online = true
        await model.refresh()
        let stopped = await model.performTimerCommand(.stop)
        XCTAssertEqual(stopped, .synced)
        let alreadyStopped = await model.performTimerCommand(.stop)
        XCTAssertEqual(alreadyStopped, .noRunningTimer)

        server.rejectToken = true
        let blocked = await model.performTimerCommand(.startLast)
        XCTAssertEqual(blocked, .syncBlocked)
        XCTAssertEqual(model.pendingCount, 1)
    }

    func testFailedQueueWriteDoesNotStopOrReplaceRunningTimer() async throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data().write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let queue = OfflineQueue(fileURL: file.appendingPathComponent("queue.json"))
        let server = FakeServer()
        server.seed(id: 75, start: "2026-10-22T09:00:00Z", stop: nil, desc: "Still running")
        let defaults = UserDefaults(suiteName: "tt.tests.intent.\(UUID().uuidString)")!
        let creds = InMemoryCredentialStore(Credentials(baseURL: URL(string: "https://api.example.com")!, token: "tok"))
        let model = AppModel(credentials: creds, transport: server, queue: queue, defaults: defaults)
        await model.refresh()

        XCTAssertNil(model.startTimer(EntryDraft(description: "New timer", projectId: 7)))
        let stop = await model.performTimerCommand(.stop)
        XCTAssertEqual(stop, .saveFailed)
        XCTAssertEqual(model.running?.id, 75)
        XCTAssertEqual(SharedStore.load(defaults: defaults).running?.id, 75)
        XCTAssertTrue(model.queue.isEmpty)
        XCTAssertTrue(server.callsMatching("PUT", "/api/v9/workspaces/100/time_entries/75").isEmpty)
    }

    func testReloadRestoresPendingStandaloneStartAndStop() async {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("queue.json")
        let cache = directory.appendingPathComponent("cache.json")
        let defaults = UserDefaults(suiteName: "tt.tests.intent.\(UUID().uuidString)")!
        let creds = InMemoryCredentialStore(Credentials(baseURL: URL(string: "https://api.example.com")!, token: "tok"))
        let server = FakeServer()
        server.seed(id: 76, start: "2026-10-21T09:00:00Z", stop: "2026-10-21T10:00:00Z", desc: "Previous work")
        let model = AppModel(credentials: creds, transport: server, queue: OfflineQueue(fileURL: file), defaults: defaults, cacheURL: cache)
        await model.refresh()

        server.online = false
        let now = Date()
        let start = await TimerActions.performStandalone(.startLast, store: creds, now: now, transport: server,
                                                         queue: OfflineQueue(fileURL: file), defaults: defaults)
        XCTAssertEqual(start, .pending)
        XCTAssertNil(model.running)

        model.reloadQueueFromDisk()
        model.reloadQueueFromDisk()
        XCTAssertEqual(model.entries.filter(\.isRunning).count, 1)
        XCTAssertEqual(model.running?.description, "Previous work")
        XCTAssertTrue(model.running?.isLocalOnly == true)

        server.online = true
        await model.refresh()
        XCTAssertGreaterThan(model.running?.id ?? 0, 0)
        XCTAssertTrue(OfflineQueue(fileURL: file).isEmpty)
        XCTAssertEqual(server.entries.count, 2)

        server.online = false
        let stop = await TimerActions.performStandalone(.stop, store: creds, now: now.addingTimeInterval(60), transport: server,
                                                        queue: OfflineQueue(fileURL: file), defaults: defaults)
        XCTAssertEqual(stop, .pending)
        XCTAssertNotNil(model.running)

        let relaunched = AppModel(credentials: creds, transport: server, queue: OfflineQueue(fileURL: file),
                                  defaults: defaults, cacheURL: cache)
        XCTAssertNil(relaunched.running)
        model.reloadQueueFromDisk()
        XCTAssertNil(model.running)

        server.online = true
        await model.refresh()
        XCTAssertNil(model.running)
        XCTAssertTrue(OfflineQueue(fileURL: file).isEmpty)
        XCTAssertNotNil(server.entries.last?["stop"])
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

    func testNewerSnapshotSurvivesAnOlderReadableFile() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let url = folder.appendingPathComponent("queue.json")
        let defaults = UserDefaults(suiteName: "tt.tests.snapshot.\(UUID().uuidString)")!
        var snap = TimerSnapshot(connected: true, owner: "same-account")
        XCTAssertTrue(SharedStore.save(snap, defaults: defaults, queueURL: url))
        snap.updatedAt = snap.updatedAt.addingTimeInterval(60)
        snap.completedToday += 60
        XCTAssertTrue(SharedStore.save(snap, defaults: defaults))
        XCTAssertEqual(SharedStore.load(defaults: defaults, queueURL: url).completedToday, snap.completedToday)
    }

    func testAppStartReconcilesWidgetAndRespectsItsCommandLock() async throws {
        let server = FakeServer()
        server.seed(id: 51, start: "2026-10-22T09:00:00Z", stop: "2026-10-22T10:00:00Z", desc: "Previous")
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let url = directory.appendingPathComponent("queue.json")
        let credentials = InMemoryCredentialStore(Credentials(baseURL: URL(string: "https://api.example.com")!, token: "tok"))
        let defaults = UserDefaults(suiteName: "tt.tests.widget.\(UUID().uuidString)")!
        let now = date("2026-10-22T11:00:00Z")
        let m = AppModel(credentials: credentials, transport: server, queue: OfflineQueue(fileURL: url, shared: true),
                         defaults: defaults, cacheURL: directory.appendingPathComponent("cache.json"), clock: { now })
        await m.refresh()
        server.online = false
        let start = await TimerActions.performStandalone(.startLast, store: credentials, now: now,
                                                         transport: server, queue: OfflineQueue(fileURL: url, shared: true), defaults: defaults)
        XCTAssertEqual(start, .pending)
        let widget = OfflineQueue(fileURL: url, shared: true)
        let draft = EntryDraft(description: "Replacement", projectId: 7)
        let blocked = widget.withLocalTimerCommand { m.startTimer(draft) == nil }
        XCTAssertEqual(blocked, true)
        XCTAssertEqual(widget.count, 1)
        XCTAssertNotNil(m.startTimer(draft, at: now.addingTimeInterval(60)))
        let projected = widget.projectedEntries(over: [], userId: 1)
        XCTAssertEqual(projected.filter { $0.isRunning }.map { $0.description }, ["Replacement"])
        XCTAssertEqual(projected.first { $0.description == "Previous" }?.stop, now.addingTimeInterval(60))
    }

    func testAppRestoresAWidgetStartAndStopFromTheSharedQueue() async throws {
        let server = FakeServer()
        server.seed(id: 51, start: "2026-10-22T09:00:00Z", stop: "2026-10-22T10:00:00Z", desc: "Previous")
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let url = directory.appendingPathComponent("queue.json")
        let credentials = InMemoryCredentialStore(Credentials(baseURL: URL(string: "https://api.example.com")!, token: "tok"))
        let defaults = UserDefaults(suiteName: "tt.tests.widget.\(UUID().uuidString)")!
        let now = date("2026-10-22T11:00:00Z")
        let m = AppModel(credentials: credentials, transport: server, queue: OfflineQueue(fileURL: url, shared: true),
                         defaults: defaults, cacheURL: directory.appendingPathComponent("cache.json"), clock: { now })
        await m.refresh()
        server.online = false
        let start = await TimerActions.performStandalone(.startLast, store: credentials, now: now,
                                                         transport: server, queue: OfflineQueue(fileURL: url, shared: true), defaults: defaults)
        XCTAssertEqual(start, .pending)
        m.reloadQueueFromDisk()
        m.reloadQueueFromDisk()
        XCTAssertEqual(m.entries.filter(\.isRunning).count, 1)

        let stop = await TimerActions.performStandalone(.stop, store: credentials, now: now.addingTimeInterval(60),
                                                        transport: server, queue: OfflineQueue(fileURL: url, shared: true), defaults: defaults)
        XCTAssertEqual(stop, .pending)
        m.reloadQueueFromDisk()
        XCTAssertNil(m.running)
        XCTAssertEqual(m.entries.count, 2)

        server.online = true
        await m.refresh()
        XCTAssertEqual(m.pendingCount, 0)
        XCTAssertEqual(server.entries.count, 2)
        XCTAssertNil(m.running)
    }

    func testAppShortcutReportsItsOwnDeliveryResult() async {
        let server = FakeServer()
        let m = makeModel(server: server)
        await m.refresh()
        let missing = await TimerActions.perform(.startLast)
        XCTAssertEqual(missing, .noPreviousEntry)
        server.seed(id: 52, start: "2026-10-22T09:00:00Z", stop: "2026-10-22T10:00:00Z", desc: "Previous")
        await m.refresh()
        let started = await TimerActions.perform(.startLast)
        XCTAssertEqual(started, .synced)
        let duplicate = await TimerActions.perform(.startLast)
        XCTAssertEqual(duplicate, .alreadyRunning)
    }

    func testRefreshFromPreviousServerCannotOverwriteCurrentAccount() async throws {
        let transport = SwitchableTransport()
        transport.old.seed(id: 53, start: "2026-09-11T09:00:00Z", stop: "2026-09-11T10:00:00Z", desc: "Previous account")
        transport.new.seed(id: 54, start: "2026-12-11T09:00:00Z", stop: "2026-12-11T10:00:00Z", desc: "Current account")
        let now = date("2026-12-12T08:00:00Z")
        let credentials = InMemoryCredentialStore()
        let m = AppModel(credentials: credentials, transport: transport, queue: OfflineQueue(),
                         defaults: UserDefaults(suiteName: "tt.tests.account.\(UUID().uuidString)")!, clock: { now })
        let old = URL(string: "https://old.example.com")!
        let new = URL(string: "https://new.example.com")!
        try await m.connect(baseURL: old, token: "old-test-token")
        await transport.holdOldHistory()
        let refresh = Task { await m.refresh() }
        await transport.waitForOldHistory()
        let switchAccount = Task { try await m.connect(baseURL: new, token: "new-test-token") }
        for _ in 0..<1000 {
            if credentials.load()?.baseURL == new { break }
            await Task.yield()
        }
        XCTAssertEqual(credentials.load()?.baseURL, new)
        await transport.releaseOldHistory()
        await refresh.value
        try await switchAccount.value
        XCTAssertEqual(m.entries.map(\.description), ["Current account"])
        XCTAssertEqual(SharedStore.load(defaults: m.defaults).last?.description, "Current account")
    }

    func testEntryEditorChangesDoNotAppearWhenStorageFails() async throws {
        let parentFile = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data().write(to: parentFile)
        defer { try? FileManager.default.removeItem(at: parentFile) }
        let server = FakeServer()
        server.seed(id: 55, start: "2026-10-22T09:00:00Z", stop: "2026-10-22T10:00:00Z", desc: "Keep")
        let credentials = InMemoryCredentialStore(Credentials(baseURL: URL(string: "https://api.example.com")!, token: "tok"))
        let m = AppModel(credentials: credentials, transport: server,
                         queue: OfflineQueue(fileURL: parentFile.appendingPathComponent("queue.json")),
                         defaults: UserDefaults(suiteName: "tt.tests.editor.\(UUID().uuidString)")!)
        await m.refresh()
        let original = try XCTUnwrap(m.entries.first)
        XCTAssertFalse(m.createEntry(NewEntry(workspaceId: 100, description: "Do not add", projectId: 7, start: Date())))
        XCTAssertFalse(m.updateEntry(original, patch: EntryPatch(description: "Do not replace")))
        XCTAssertFalse(m.deleteEntry(original))
        XCTAssertEqual(m.entries, [original])
        XCTAssertEqual(m.pendingCount, 0)
    }

    func testUpgradePreservesUnattributedChangesAndLetsCurrentAccountRecord() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let url = folder.appendingPathComponent("queue.json")
        let legacy = OfflineQueue(fileURL: url)
        let tempId = legacy.allocateTempId()
        legacy.enqueue(.create(tempId: tempId, entry: NewEntry(workspaceId: 100, description: "Prior account", start: Date())))
        let rawQueue = try Data(contentsOf: url)
        let server = FakeServer()
        let credentials = InMemoryCredentialStore(Credentials(baseURL: URL(string: "https://api.example.com")!, token: "replacement"))
        let upgraded = OfflineQueue(fileURL: url, shared: true, accountScoped: true)
        let m = AppModel(credentials: credentials, transport: server, queue: upgraded,
                         defaults: UserDefaults(suiteName: "tt.tests.upgrade.\(UUID().uuidString)")!)
        await m.refresh()
        XCTAssertEqual(m.syncState, .synced)
        XCTAssertTrue(m.hasHeldOfflineChanges)
        XCTAssertTrue(m.entries.isEmpty)
        XCTAssertEqual(m.pendingCount, 0)
        XCTAssertFalse(server.calls.contains { $0.method == "POST" })
        let archives = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
        let archive = try XCTUnwrap(archives.first { $0.lastPathComponent.hasPrefix("queue.json.held-") })
        XCTAssertEqual(try Data(contentsOf: archive), rawQueue)
        XCTAssertNotNil(m.startTimer(EntryDraft(description: "Current account", projectId: 7)))
        await m.refresh()
        XCTAssertEqual(m.entries.map(\.description), ["Current account"])
        XCTAssertEqual(try Data(contentsOf: archive), rawQueue)
    }
}

private actor SwitchableTransport: HTTPTransport {
    let old = FakeServer()
    let new = FakeServer()
    private var holding = false
    private var paused: CheckedContinuation<Void, Never>?
    private var waiter: CheckedContinuation<Void, Never>?

    func holdOldHistory() { holding = true }

    func waitForOldHistory() async {
        guard paused == nil else { return }
        await withCheckedContinuation { waiter = $0 }
    }

    func releaseOldHistory() {
        holding = false
        paused?.resume()
        paused = nil
    }

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let isOld = request.url?.host == "old.example.com"
        if isOld && holding && request.url?.path == "/api/v9/me/time_entries" {
            await withCheckedContinuation { continuation in
                paused = continuation
                waiter?.resume()
                waiter = nil
            }
        }
        return try await (isOld ? old : new).send(request)
    }
}

final class TimerActionsStandaloneTests: XCTestCase {
    private let testCredentials = Credentials(baseURL: URL(string: "https://api.example.com")!, token: "tok")

    private func connectedSnapshot() -> TimerSnapshot {
        var snapshot = TimerSnapshot()
        snapshot.connected = true
        snapshot.owner = SharedStore.owner(for: testCredentials)
        snapshot.userId = 1
        return snapshot
    }

    func testStopFromWidgetUpdatesSnapshotAndReplaysQueue() async throws {
        let server = FakeServer()
        server.seed(id: 60, start: "2026-10-22T09:00:00Z", stop: nil, desc: "Live")
        let defaults = UserDefaults(suiteName: "tt.tests.intent.\(UUID().uuidString)")!
        var snap = connectedSnapshot()
        snap.running = .init(id: 60, workspaceId: 100, description: "Live", projectName: nil, projectColor: nil, start: date("2026-10-22T09:00:00Z"))
        SharedStore.save(snap, defaults: defaults)
        let creds = InMemoryCredentialStore(testCredentials)
        let queue = OfflineQueue()
        let outcome = await TimerActions.performStandalone(.stop, store: creds, now: date("2026-10-22T10:00:00Z"),
                                                           transport: server, queue: queue, defaults: defaults)
        XCTAssertEqual(outcome, .synced)
        XCTAssertNil(SharedStore.load(defaults: defaults).running)
        XCTAssertTrue(queue.isEmpty)
        XCTAssertEqual(server.callsMatching("PUT", "/api/v9/workspaces/100/time_entries/60").count, 1)
    }

    func testOfflineStopStaysQueuedForTheApp() async throws {
        let server = FakeServer(); server.online = false
        let defaults = UserDefaults(suiteName: "tt.tests.intent2.\(UUID().uuidString)")!
        var snap = connectedSnapshot()
        snap.running = .init(id: 61, workspaceId: 100, description: "Live", projectName: nil, projectColor: nil, start: Date().addingTimeInterval(-600))
        SharedStore.save(snap, defaults: defaults)
        let creds = InMemoryCredentialStore(testCredentials)
        let queue = OfflineQueue()
        let outcome = await TimerActions.performStandalone(.stop, store: creds, now: Date(), transport: server, queue: queue, defaults: defaults)
        XCTAssertEqual(outcome, .pending)
        XCTAssertNil(SharedStore.load(defaults: defaults).running)
        XCTAssertEqual(queue.count, 1)
    }

    func testStartLastCreatesRunningEntry() async throws {
        let server = FakeServer()
        let defaults = UserDefaults(suiteName: "tt.tests.intent3.\(UUID().uuidString)")!
        var snap = connectedSnapshot()
        snap.last = .init(workspaceId: 100, description: "Docs", projectId: 7, projectName: "Website", projectColor: nil, tagIds: [], billable: false, canRestart: true)
        SharedStore.save(snap, defaults: defaults)
        let creds = InMemoryCredentialStore(testCredentials)
        let result = await TimerActions.performStandalone(.startLast, store: creds, now: Date(),
                                                          transport: server, queue: OfflineQueue(), defaults: defaults)
        XCTAssertEqual(result, .synced)
        let after = SharedStore.load(defaults: defaults)
        XCTAssertEqual(after.running?.description, "Docs")
        XCTAssertGreaterThan(after.running?.id ?? 0, 0)         // temp id swapped for the server id
        XCTAssertEqual(server.entries.count, 1)

        let repeated = await TimerActions.performStandalone(.startLast, store: creds, now: Date(), transport: server,
                                                            queue: OfflineQueue(), defaults: defaults)
        XCTAssertEqual(repeated, .alreadyRunning)
        XCTAssertEqual(SharedStore.load(defaults: defaults).running, after.running)
        XCTAssertEqual(server.entries.count, 1)
    }

    func testStartLastWithoutProjectKeepsSnapshotAndQueueUnchanged() async {
        let defaults = UserDefaults(suiteName: "tt.tests.requiredProject.\(UUID().uuidString)")!
        var snap = connectedSnapshot()
        snap.last = .init(workspaceId: 100, description: "Draft", projectId: nil, projectName: nil, projectColor: nil, tagIds: [], billable: false, canRestart: true)
        SharedStore.save(snap, defaults: defaults)
        let queue = OfflineQueue()
        let server = FakeServer()
        let creds = InMemoryCredentialStore(testCredentials)
        let outcome = await TimerActions.performStandalone(.startLast, store: creds, now: Date(),
                                                           transport: server, queue: queue, defaults: defaults)
        XCTAssertEqual(outcome, .projectRequired)
        XCTAssertEqual(SharedStore.load(defaults: defaults), snap)
        XCTAssertTrue(queue.isEmpty)
        XCTAssertTrue(server.entries.isEmpty)
    }

    func testUnwritableQueueDoesNotClaimTheTimerStarted() async throws {
        let defaults = UserDefaults(suiteName: "tt.tests.intent-storage.\(UUID().uuidString)")!
        var snap = connectedSnapshot()
        snap.last = .init(workspaceId: 100, description: "Docs", projectId: 7, projectName: nil, projectColor: nil,
                          tagIds: [], billable: false, canRestart: true)
        let credentials = InMemoryCredentialStore(testCredentials)
        SharedStore.save(snap, defaults: defaults)
        let parentFile = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data().write(to: parentFile)
        defer { try? FileManager.default.removeItem(at: parentFile) }
        let server = FakeServer()
        let queue = OfflineQueue(fileURL: parentFile.appendingPathComponent("queue.json"))
        let result = await TimerActions.performStandalone(.startLast, store: credentials, now: Date(),
                                                          transport: server, queue: queue, defaults: defaults)
        XCTAssertEqual(result, .saveFailed)
        XCTAssertEqual(SharedStore.load(defaults: defaults), snap)
        XCTAssertTrue(queue.isEmpty)
        XCTAssertTrue(server.entries.isEmpty)
    }

    func testStandaloneMissingHistoryReportsWhyItDidNotStart() async {
        let defaults = UserDefaults(suiteName: "tt.tests.intent.\(UUID().uuidString)")!
        let queue = OfflineQueue()
        let credentials = InMemoryCredentialStore(testCredentials)
        SharedStore.save(connectedSnapshot(), defaults: defaults)
        let result = await TimerActions.performStandalone(.startLast, store: credentials, now: Date(),
                                                          queue: queue, defaults: defaults)
        XCTAssertEqual(result, .noPreviousEntry)
        XCTAssertTrue(queue.isEmpty)
    }

    func testStandaloneStartReportsBlockedSyncAndKeepsSavedChange() async {
        let defaults = UserDefaults(suiteName: "tt.tests.intent.\(UUID().uuidString)")!
        var snap = connectedSnapshot()
        snap.last = .init(workspaceId: 100, description: "Docs", projectId: 7, projectName: "Website", projectColor: nil, tagIds: [], billable: false, canRestart: true)
        SharedStore.save(snap, defaults: defaults)
        let creds = InMemoryCredentialStore(testCredentials)
        let server = FakeServer()
        server.rejectToken = true
        let queue = OfflineQueue()
        let outcome = await TimerActions.performStandalone(.startLast, store: creds, now: Date(),
                                                           transport: server, queue: queue, defaults: defaults)
        XCTAssertEqual(outcome, .syncBlocked)
        XCTAssertEqual(queue.count, 1)
        XCTAssertEqual(SharedStore.load(defaults: defaults).running?.description, "Docs")
        XCTAssertTrue(server.entries.isEmpty)
    }

    func testStandaloneStartRejectsProjectFromAnotherWorkspace() async {
        let defaults = UserDefaults(suiteName: "tt.tests.foreign-project.\(UUID().uuidString)")!
        var snapshot = connectedSnapshot()
        snapshot.last = .init(workspaceId: 100, description: "Historical", projectId: 7,
                              projectName: nil, projectColor: nil, tagIds: [], billable: false, canRestart: false)
        SharedStore.save(snapshot, defaults: defaults)
        let queue = OfflineQueue()
        let server = FakeServer()
        let result = await TimerActions.performStandalone(.startLast, store: InMemoryCredentialStore(testCredentials),
                                                          now: Date(), transport: server, queue: queue, defaults: defaults)
        XCTAssertEqual(result, .projectRequired)
        XCTAssertEqual(SharedStore.load(defaults: defaults), snapshot)
        XCTAssertTrue(queue.isEmpty)
        XCTAssertTrue(server.calls.isEmpty)
    }

    func testAnotherAccountCannotReplayOrReplaceOwnedPendingWork() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let url = folder.appendingPathComponent("queue.json")
        let defaults = UserDefaults(suiteName: "tt.tests.foreign-account.\(UUID().uuidString)")!
        let originalQueue = OfflineQueue(fileURL: url, shared: true, accountScoped: true)
        XCTAssertTrue(originalQueue.authorize(owner: SharedStore.owner(for: testCredentials)))
        let id = try XCTUnwrap(originalQueue.reserveTempId())
        XCTAssertTrue(originalQueue.saveOperations([.create(tempId: id, entry: NewEntry(workspaceId: 100,
            description: "Original account", projectId: 7, start: Date()))]))
        let originalQueueData = try Data(contentsOf: url)

        let replacement = Credentials(baseURL: testCredentials.baseURL, token: "different-account")
        var snapshot = connectedSnapshot()
        snapshot.owner = SharedStore.owner(for: replacement)
        snapshot.last = .init(workspaceId: 100, description: "Replacement account", projectId: 7,
                              projectName: nil, projectColor: nil, tagIds: [], billable: false, canRestart: true)
        XCTAssertTrue(SharedStore.save(snapshot, defaults: defaults, queueURL: url))
        let server = FakeServer()
        let result = await TimerActions.performStandalone(.startLast, store: InMemoryCredentialStore(replacement),
            now: Date(), transport: server, queue: OfflineQueue(fileURL: url, shared: true, accountScoped: true),
            defaults: defaults)
        XCTAssertEqual(result, .queueHeld)
        XCTAssertEqual(try Data(contentsOf: url), originalQueueData)
        XCTAssertEqual(SharedStore.load(defaults: defaults, queueURL: url), snapshot)
        XCTAssertTrue(server.calls.isEmpty)
    }

    func testConcurrentShortcutStartsUseOneSharedTimer() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let url = folder.appendingPathComponent("queue.json")
        let defaults = UserDefaults(suiteName: "tt.tests.intent-concurrent.\(UUID().uuidString)")!
        let credentials = testCredentials
        let store = InMemoryCredentialStore(credentials)
        var snap = connectedSnapshot()
        snap.last = .init(workspaceId: 100, description: "Focus", projectId: 7, projectName: nil, projectColor: nil,
                          tagIds: [], billable: false, canRestart: true)
        XCTAssertTrue(SharedStore.save(snap, defaults: defaults, queueURL: url))
        let server = FakeServer()
        let now = Date()
        async let a = TimerActions.performStandalone(.startLast, store: store, now: now, transport: server,
                                                     queue: OfflineQueue(fileURL: url, shared: true), defaults: defaults)
        async let b = TimerActions.performStandalone(.startLast, store: store, now: now, transport: server,
                                                     queue: OfflineQueue(fileURL: url, shared: true), defaults: defaults)
        let results = await [a, b]
        XCTAssertEqual(results.filter { $0 == .synced }.count, 1)
        XCTAssertTrue(results.contains(.busy) || results.contains(.alreadyRunning))
        XCTAssertEqual(server.entries.count, 1)
    }

    func testNativeCreateRetriesTheSameReceiptAfterLossAndServerRollback() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let url = folder.appendingPathComponent("queue.json")
        let defaults = UserDefaults(suiteName: "tt.tests.intent-receipt.\(UUID().uuidString)")!
        let credentials = testCredentials
        let store = InMemoryCredentialStore(credentials)
        var snap = connectedSnapshot()
        snap.last = .init(workspaceId: 100, description: "Focus", projectId: 7, projectName: nil, projectColor: nil,
                          tagIds: [], billable: false, canRestart: true)
        XCTAssertTrue(SharedStore.save(snap, defaults: defaults, queueURL: url))
        let server = FakeServer()
        server.loseNextCreateResponse = true
        let now = Date()
        let queue = OfflineQueue(fileURL: url, shared: true, accountScoped: true)
        let started = await TimerActions.performStandalone(.startLast, store: store, now: now, transport: server,
                                                           queue: queue, defaults: defaults)
        XCTAssertEqual(started, .pending)
        XCTAssertEqual(server.entries.count, 1)

        server.offlineReplayAvailable = false
        let reopened = OfflineQueue(fileURL: url, shared: true, accountScoped: true)
        let stopped = await TimerActions.performStandalone(.stop, store: store, now: now.addingTimeInterval(60),
                                                           transport: server, queue: reopened, defaults: defaults)
        XCTAssertEqual(stopped, .pending)
        XCTAssertEqual(reopened.count, 2)
        XCTAssertTrue(server.callsMatching("POST", "/api/v9/workspaces/100/time_entries").isEmpty)

        server.offlineReplayAvailable = true
        let client = APIClient(baseURL: credentials.baseURL, token: credentials.token, transport: server)
        let outcome = await reopened.replay(using: APIQueueExecutor(client: client, replayUserId: 1))
        XCTAssertEqual(outcome, .synced(sent: 2))
        XCTAssertEqual(server.entries.count, 1)
        XCTAssertNotNil(server.entries[0]["stop"])
    }
}
