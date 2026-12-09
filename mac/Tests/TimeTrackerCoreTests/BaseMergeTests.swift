import XCTest
@testable import TimeTrackerCore

final class BaseMergeTests: XCTestCase {
    func testRecordingBaseCapturesOnlyChangedFields() {
        let e = entry(start: "2026-10-22T08:00:00Z", stop: "2026-10-22T09:00:00Z", desc: "Old", project: 7)
        let p = EntryPatch(description: "New", billable: false).recordingBase(from: e)
        XCTAssertEqual(p.base?["description"], .string("Old"))
        XCTAssertEqual(p.base?["billable"], .bool(true))
        XCTAssertNil(p.base?["project_id"])
    }

    func testMergeKeepsOldestBase() {
        let e1 = entry(start: "2026-10-22T08:00:00Z", stop: "2026-10-22T09:00:00Z", desc: "A")
        let first = EntryPatch(description: "B").recordingBase(from: e1)
        var e2 = e1; e2.description = "B"
        let second = EntryPatch(description: "C").recordingBase(from: e2)
        XCTAssertEqual(first.merged(with: second).base?["description"], .string("A"))
    }

    func testUpdateSendsBase() async throws {
        let t = MockTransport { _ in (200, Data(#"{"id":2,"workspace_id":1,"start":"2026-10-22T08:00:00Z","stop":"2026-10-22T09:00:00Z","duration":3600,"description":"x"}"#.utf8)) }
        let c = APIClient(baseURL: URL(string: "https://x.test")!, token: "t", transport: t)
        let e = entry(start: "2026-10-22T08:00:00Z", stop: "2026-10-22T09:00:00Z", desc: "Old")
        _ = try await c.updateEntry(workspaceId: 1, id: 2, patch: EntryPatch(description: "New").recordingBase(from: e))
        let body = try JSONSerialization.jsonObject(with: try XCTUnwrap(t.calls[0].body)) as? [String: Any]
        XCTAssertEqual((body?["_base"] as? [String: Any])?["description"] as? String, "Old")
    }
}
