import XCTest
@testable import TimeTrackerCore

final class ExtrasTests: XCTestCase {
    func testDecodesGoalsAndInvitations() throws {
        let goals = try JSONDecoder().decode([Goal].self, from: fixture("goals"))
        XCTAssertEqual(goals[0].name, "Daily focus"); XCTAssertEqual(goals[0].fraction, 0.5); XCTAssertFalse(goals[0].isLimit)
        let inv = try JSONDecoder().decode([EntryInvitation].self, from: fixture("invitations"))
        XCTAssertEqual(inv[0].senderName, "Ada Admin"); XCTAssertEqual(inv[0].timeEntry?.description, "Creative brief")
    }

    func testSSEParser() {
        var p = SSEParser()
        let lines = [": keep-alive", "", "event: time_entries", "id: 12.5", #"data: [{"id":1}]"#, "", "event: other", "data: x", ""]
        var events: [SSEParser.Event] = []
        for l in lines { if let e = p.feed(line: l) { events.append(e) } }
        XCTAssertEqual(events.map(\.name), ["time_entries", "other"])
        XCTAssertEqual(events[0].data, #"[{"id":1}]"#); XCTAssertEqual(events[0].id, "12.5"); XCTAssertEqual(p.lastId, "12.5")
    }

    func testSSEMultilineData() {
        var p = SSEParser()
        _ = p.feed(line: "data: a"); _ = p.feed(line: "data: b")
        XCTAssertEqual(p.feed(line: "")?.data, "a\nb")
    }

    func testRequiredFieldsMessage() {
        let e = APIError.http(status: 400, message: "Fill out the required fields: project, description")
        XCTAssertEqual(e.requiredFieldsMessage, "Fill out the required fields: project, description")
        XCTAssertNil(APIError.http(status: 400, message: "Start time cannot be in the future").requiredFieldsMessage)
        XCTAssertNil(APIError.http(status: 500, message: "required fields").requiredFieldsMessage)
    }

    func testCalendarReminderOnlyWhenEventStartsAndNoTimer() {
        let now = date("2026-10-22T09:00:30Z")
        let started = CalendarReminder.Candidate(id: "a", title: "Standup", start: date("2026-10-22T09:00:00Z"))
        let later = CalendarReminder.Candidate(id: "b", title: "Review", start: date("2026-10-22T11:00:00Z"))
        let old = CalendarReminder.Candidate(id: "c", title: "Earlier", start: date("2026-10-22T08:00:00Z"))
        XCTAssertEqual(CalendarReminder.due([started, later, old], now: now, notified: [], timerRunning: false), [started])
        XCTAssertEqual(CalendarReminder.due([started], now: now, notified: ["a"], timerRunning: false), [])
        XCTAssertEqual(CalendarReminder.due([started], now: now, notified: [], timerRunning: true), [])
    }

    func testRequiredFieldsRefusalKeepsTimerRunningSemantics() async throws {
        // The client surfaces the server's 400 untouched so the app can show it and leave the entry running.
        let c = APIClient(baseURL: URL(string: "https://x.test")!, token: "t", transport: MockTransport { _ in
            (400, Data(#""Fill out the required fields: project""#.utf8)) })
        do { _ = try await c.stopEntry(workspaceId: 1, id: 2, at: Date()); XCTFail() }
        catch { XCTAssertEqual((error as? APIError)?.requiredFieldsMessage, "Fill out the required fields: project"); XCTAssertFalse((error as! APIError).isTransient) }
    }
}
