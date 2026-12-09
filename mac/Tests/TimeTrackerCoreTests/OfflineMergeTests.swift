import XCTest
@testable import TimeTrackerCore

/// Minimal server model of docs/API.md "Per-field offline merge": a field equal to `_base` is untouched.
final class MergingServer: QueueExecutor, @unchecked Sendable {
    var entry: TTTimeEntry
    private(set) var lastPatch: EntryPatch?
    init(_ e: TTTimeEntry) { entry = e }
    func create(_ e: NewEntry) async throws -> TTTimeEntry { entry }
    func stop(workspaceId: Int, id: Int, at: Date) async throws -> TTTimeEntry { entry }
    func delete(workspaceId: Int, id: Int) async throws {}
    func update(workspaceId: Int, id: Int, patch: EntryPatch) async throws -> TTTimeEntry {
        lastPatch = patch
        func changed(_ f: String, _ v: JSONValue) -> Bool { patch.base?[f] != v }   // no base => always applied
        if let d = patch.description, changed("description", .string(d)) { entry.description = d }
        if let b = patch.billable, changed("billable", .bool(b)) { entry.billable = b }
        if patch.clearProject || patch.projectId != nil {
            let v: JSONValue = patch.clearProject ? .null : .number(Double(patch.projectId!))
            if changed("project_id", v) { entry.projectId = patch.clearProject ? nil : patch.projectId }
        }
        return entry
    }
}

final class OfflineMergeTests: XCTestCase {
    let seen = entry(id: 50, start: "2026-10-22T08:00:00Z", stop: "2026-10-22T09:00:00Z", desc: "Old", project: 7)

    func testTwoDevicesEditingDifferentFieldsBothSurvive() async {
        // This Mac, offline, saves the whole edit form: description changed, project/billable unchanged.
        let q = OfflineQueue()
        let patch = EntryPatch(description: "Mac description", projectId: 7, billable: true).recordingBase(from: seen)
        q.enqueue(.update(id: 50, workspaceId: 100, patch: patch))
        // Meanwhile another device changed the project and billable on the server.
        var server = seen; server.projectId = 9; server.billable = false
        let s = MergingServer(server)
        let out = await q.replay(using: s)
        XCTAssertEqual(out, .synced(sent: 1))
        XCTAssertEqual(s.entry.description, "Mac description")   // our change applied
        XCTAssertEqual(s.entry.projectId, 9)                     // theirs kept
        XCTAssertFalse(s.entry.billable)                         // theirs kept
    }

    func testSameFieldLastWriteWins() async {
        let q = OfflineQueue()
        q.enqueue(.update(id: 50, workspaceId: 100, patch: EntryPatch(description: "Mac wins").recordingBase(from: seen)))
        var server = seen; server.description = "Other device"
        let s = MergingServer(server)
        _ = await q.replay(using: s)
        XCTAssertEqual(s.entry.description, "Mac wins")
    }

    func testRevertingAFieldAcrossTwoOfflineEditsIsStillSent() async {
        // Edit 1: Old -> B, edit 2: B -> Old. Merged into one update whose base is the oldest value ("Old"),
        // so the net result (no change) must not clobber a newer server value either.
        let q = OfflineQueue()
        q.enqueue(.update(id: 50, workspaceId: 100, patch: EntryPatch(description: "B").recordingBase(from: seen)))
        var local = seen; local.description = "B"
        q.enqueue(.update(id: 50, workspaceId: 100, patch: EntryPatch(description: "Old").recordingBase(from: local)))
        XCTAssertEqual(q.count, 1)
        guard case .update(_, _, let p) = q.pending[0].op else { return XCTFail() }
        XCTAssertEqual(p.description, "Old"); XCTAssertEqual(p.base?["description"], .string("Old"))
        var server = seen; server.description = "Newer elsewhere"
        let s = MergingServer(server)
        _ = await q.replay(using: s)
        XCTAssertEqual(s.entry.description, "Newer elsewhere")   // we did not really change it, so theirs survives
    }

    func testUpdatesOfDifferentEntriesAreNotMerged() {
        let q = OfflineQueue()
        q.enqueue(.update(id: 50, workspaceId: 100, patch: EntryPatch(description: "a")))
        q.enqueue(.update(id: 51, workspaceId: 100, patch: EntryPatch(description: "b")))
        XCTAssertEqual(q.count, 2)
    }

    func testBaseSurvivesPersistence() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("tt-base-\(UUID().uuidString)/q.json")
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        let q = OfflineQueue(fileURL: url)
        q.enqueue(.update(id: 50, workspaceId: 100, patch: EntryPatch(description: "x", projectId: 7).recordingBase(from: seen)))
        guard case .update(_, _, let p) = OfflineQueue(fileURL: url).pending[0].op else { return XCTFail() }
        XCTAssertEqual(p.base?["description"], .string("Old")); XCTAssertEqual(p.base?["project_id"], .number(7))
    }

    func testMergeHeadersAreParsed() async throws {
        let transport = HeaderTransport(headers: ["X-TT-Merge-Applied": "description", "X-TT-Merge-Kept-Server": "project_id, billable"])
        let c = APIClient(baseURL: URL(string: "https://x.test")!, token: "t", transport: transport)
        let r = try await c.updateEntryMerged(workspaceId: 1, id: 2, patch: EntryPatch(description: "x").recordingBase(from: seen))
        XCTAssertEqual(r.merge, APIClient.MergeInfo(applied: ["description"], keptServer: ["project_id", "billable"]))
    }

    func testPatchWithoutBaseSendsNoBase() async throws {
        let t = MockTransport { _ in (200, Data(#"{"id":2,"workspace_id":1,"start":"2026-10-22T08:00:00Z","description":"x"}"#.utf8)) }
        let c = APIClient(baseURL: URL(string: "https://x.test")!, token: "t", transport: t)
        _ = try await c.updateEntry(workspaceId: 1, id: 2, patch: EntryPatch(description: "x"))
        let body = try JSONSerialization.jsonObject(with: try XCTUnwrap(t.calls[0].body)) as? [String: Any]
        XCTAssertNil(body?["_base"])
    }
}

struct HeaderTransport: HTTPTransport {
    let headers: [String: String]
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        (Data(#"{"id":2,"workspace_id":1,"start":"2026-10-22T08:00:00Z","description":"x"}"#.utf8),
         HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: headers)!)
    }
}
