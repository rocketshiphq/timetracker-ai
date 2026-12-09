import XCTest
import TimeTrackerCore
@testable import TimeTracker

final class EntryGroupingTests: XCTestCase {
    let cal = gregorian()

    func testSectionsGroupByDayWithClippedTotals() {
        let now = date("2026-10-22T15:00:00Z")
        let list = [
            entry(1, "2026-10-22T09:00:00Z", "2026-10-22T10:30:00Z"),
            entry(2, "2026-10-22T11:00:00Z", nil),                       // running: counts to now (4h)
            entry(3, "2026-10-21T23:00:00Z", "2026-10-22T01:00:00Z"),    // crosses midnight: 1h on the 21st, 1h on the 22nd
            entry(4, "2026-10-20T08:00:00Z", "2026-10-20T09:00:00Z"),
        ]
        let s = EntryGrouping.sections(list, calendar: cal, now: now)
        XCTAssertEqual(s.map(\.day), [date("2026-10-22T00:00:00Z"), date("2026-10-21T00:00:00Z"), date("2026-10-20T00:00:00Z")])
        XCTAssertEqual(s[0].total, 90 * 60 + 4 * 3600 + 3600)
        XCTAssertEqual(s[0].entries.map(\.id), [2, 1])
        XCTAssertEqual(s[1].total, 3600)
        XCTAssertEqual(s[2].total, 3600)
    }

    func testDeletedEntriesAreIgnored() {
        var e = entry(1, "2026-10-22T09:00:00Z", "2026-10-22T10:00:00Z")
        e.serverDeletedAt = date("2026-10-22T11:00:00Z")
        XCTAssertTrue(EntryGrouping.sections([e], calendar: cal).isEmpty)
    }

    func testDayTitles() {
        let now = date("2026-10-22T12:00:00Z")
        XCTAssertEqual(EntryGrouping.dayTitle(date("2026-10-22T00:00:00Z"), now: now, calendar: cal), "Today")
        XCTAssertEqual(EntryGrouping.dayTitle(date("2026-10-21T00:00:00Z"), now: now, calendar: cal), "Yesterday")
        XCTAssertFalse(EntryGrouping.dayTitle(date("2026-10-15T00:00:00Z"), now: now, calendar: cal).isEmpty)
    }

    func testWeekDaysStartOnMondayOrSunday() {
        let thu = date("2026-10-22T12:00:00Z")
        XCTAssertEqual(EntryGrouping.weekDays(containing: thu, firstWeekday: 2, calendar: cal).first, date("2026-10-19T00:00:00Z"))
        XCTAssertEqual(EntryGrouping.weekDays(containing: thu, firstWeekday: 1, calendar: cal).first, date("2026-10-18T00:00:00Z"))
        XCTAssertEqual(EntryGrouping.weekDays(containing: thu, firstWeekday: 2, calendar: cal).count, 7)
    }

    func testWeekTotals() {
        let days = EntryGrouping.weekDays(containing: date("2026-10-22T12:00:00Z"), firstWeekday: 2, calendar: cal)
        let list = [entry(1, "2026-10-19T09:00:00Z", "2026-10-19T11:00:00Z"), entry(2, "2026-10-22T09:00:00Z", "2026-10-22T09:30:00Z")]
        XCTAssertEqual(EntryGrouping.weekTotals(entries: list, days: days, calendar: cal, now: date("2026-10-22T12:00:00Z")),
                       [7200, 0, 0, 1800, 0, 0, 0])
    }
}

final class ProjectGroupingTests: XCTestCase {
    let clients = [TTClient(id: 1, name: "Zeta"), TTClient(id: 2, name: "Acme")]
    lazy var projects = [
        TTProject(id: 1, name: "Beta", clientId: 1), TTProject(id: 2, name: "Alpha", clientId: 2),
        TTProject(id: 3, name: "Gamma", clientId: 2), TTProject(id: 4, name: "Solo"),
        TTProject(id: 5, name: "Old", clientId: 2, active: false),
    ]

    func testGroupsAreSortedWithNoClientLast() {
        let g = ProjectGrouping.groups(projects: projects, clients: clients)
        XCTAssertEqual(g.map(\.clientName), ["Acme", "Zeta", nil])
        XCTAssertEqual(g[0].projects.map(\.name), ["Alpha", "Gamma"])   // archived "Old" hidden
    }

    func testSearchMatchesProjectOrClient() {
        XCTAssertEqual(ProjectGrouping.groups(projects: projects, clients: clients, query: "acme").flatMap(\.projects).map(\.name), ["Alpha", "Gamma"])
        XCTAssertEqual(ProjectGrouping.groups(projects: projects, clients: clients, query: "sol").flatMap(\.projects).map(\.name), ["Solo"])
        XCTAssertTrue(ProjectGrouping.groups(projects: projects, clients: clients, query: "zzz").isEmpty)
    }
}

final class SuggestionsTests: XCTestCase {
    func testMostRecentUniqueMatchesFirst() {
        let list = [
            entry(1, "2026-10-20T09:00:00Z", "2026-10-20T10:00:00Z", desc: "Weekly report", project: 1),
            entry(2, "2026-10-21T09:00:00Z", "2026-10-21T10:00:00Z", desc: "Weekly report", project: 1),
            entry(3, "2026-10-22T09:00:00Z", "2026-10-22T10:00:00Z", desc: "Report review", project: 2),
            entry(4, "2026-10-22T11:00:00Z", "2026-10-22T12:00:00Z", desc: "Standup", project: 2),
        ]
        let s = Suggestions.matching("rep", in: list)
        XCTAssertEqual(s.map(\.description), ["Report review", "Weekly report"])
        XCTAssertEqual(Suggestions.matching("", in: list), [])
        XCTAssertEqual(Suggestions.matching("zzz", in: list), [])
    }
}

final class EntryEditorModelTests: XCTestCase {
    let now = date("2026-10-22T15:00:00Z")

    func testManualEntryDefaultsToLastHourAndBuildsNewEntry() {
        var m = EntryEditorModel(workspaceId: 100, now: now)
        XCTAssertNil(m.validate(now: now))
        m.draft.description = "Call"; m.draft.projectId = 7
        let n = m.newEntry()
        XCTAssertEqual(n.workspaceId, 100); XCTAssertEqual(n.stop, now); XCTAssertEqual(n.start, now.addingTimeInterval(-3600))
    }

    func testDurationTextOverridesEnd() {
        var m = EntryEditorModel(workspaceId: 100, now: now)
        m.draft.start = date("2026-10-22T08:00:00Z")
        m.durationText = "1:30"
        XCTAssertEqual(m.effectiveStop, date("2026-10-22T09:30:00Z"))
        m.durationText = "45m"
        XCTAssertEqual(m.effectiveStop, date("2026-10-22T08:45:00Z"))
        m.durationText = "garbage"
        XCTAssertEqual(m.effectiveStop, m.draft.stop)
    }

    func testValidation() {
        var m = EntryEditorModel(workspaceId: 100, now: now)
        m.draft.stop = m.draft.start
        XCTAssertEqual(m.validate(now: now), .stopBeforeStart)
        m.draft.start = now.addingTimeInterval(-30 * 3600); m.draft.stop = now
        XCTAssertEqual(m.validate(now: now), .tooLong)
        m.draft.start = now.addingTimeInterval(3600); m.draft.stop = now.addingTimeInterval(7200)
        XCTAssertEqual(m.validate(now: now), .futureStart)
    }

    func testPatchContainsOnlyChanges() {
        let o = entry(9, "2026-10-22T08:00:00Z", "2026-10-22T09:00:00Z", desc: "Old", project: 7, tags: [3], billable: false)
        var m = EntryEditorModel(workspaceId: 100, original: o, now: now)
        XCTAssertEqual(m.patch()?.isEmpty, true)
        m.draft.description = "New"; m.draft.billable = true; m.draft.projectId = nil
        let p = m.patch()!
        XCTAssertEqual(p.description, "New"); XCTAssertEqual(p.billable, true); XCTAssertTrue(p.clearProject)
        XCTAssertNil(p.tagIds); XCTAssertNil(p.start); XCTAssertNil(p.stop)
    }

    func testRunningEntryEditKeepsItRunning() {
        let o = entry(9, "2026-10-22T08:00:00Z", nil)
        var m = EntryEditorModel(workspaceId: 100, original: o, now: now)
        XCTAssertFalse(m.draft.hasStop)
        XCTAssertNil(m.effectiveStop)
        m.draft.description = "Renamed"
        XCTAssertNil(m.patch()?.stop)
    }
}

final class ConnectInputTests: XCTestCase {
    func testServerNormalisation() {
        XCTAssertEqual(ConnectInput.normalizedServer(" api.example.com/ ")?.absoluteString, "https://api.example.com")
        XCTAssertEqual(ConnectInput.normalizedServer("http://localhost:8812")?.absoluteString, "http://localhost:8812")
        XCTAssertNil(ConnectInput.normalizedServer("ftp://x.com"))
        XCTAssertNil(ConnectInput.normalizedServer("   "))
    }

    func testManualValidation() {
        XCTAssertEqual(ConnectInput.manual(server: "", token: "t").failureValue, .badURL)
        XCTAssertEqual(ConnectInput.manual(server: "https://a.b", token: " ").failureValue, .missingToken)
        let ok = try? ConnectInput.manual(server: "a.b", token: " tok\n").get()
        XCTAssertEqual(ok?.0.absoluteString, "https://a.b"); XCTAssertEqual(ok?.1, "tok")
    }

    func testConnectLink() {
        let url = URL(string: "timetracker://connect?token=abc123&base=http://localhost:8812")!
        let r = ConnectInput.link(url)
        XCTAssertEqual(r?.1, "abc123"); XCTAssertEqual(r?.0.absoluteString, "http://localhost:8812")
        let noBase = ConnectInput.link(URL(string: "timetracker://connect?token=zzz")!, fallback: URL(string: "https://x.test"))
        XCTAssertEqual(noBase?.0.absoluteString, "https://x.test")
        XCTAssertNil(ConnectInput.link(URL(string: "timetracker://other?token=abc")!))
        XCTAssertNil(ConnectInput.link(URL(string: "https://evil.test/connect?token=abc")!))
    }
}

private extension Result {
    var failureValue: Failure? { if case .failure(let f) = self { return f }; return nil }
}

final class NotificationPlannerTests: XCTestCase {
    let cal = gregorian()

    func testTrackRemindersFollowScheduleAndPauseWhileRunning() {
        let sched = TrackReminderSchedule(enabled: true, intervalMinutes: 60, from: "09:00", to: "11:00", weekdays: [1, 2, 3, 4, 5])
        let now = date("2026-10-22T08:00:00Z") // Thursday
        let plan = NotificationPlanner.trackReminders(schedule: sched, now: now, timerRunning: false, calendar: cal, count: 4)
        XCTAssertEqual(plan.map(\.fireDate), [date("2026-10-22T09:00:00Z"), date("2026-10-22T10:00:00Z"), date("2026-10-22T11:00:00Z"), date("2026-10-23T09:00:00Z")])
        XCTAssertTrue(NotificationPlanner.trackReminders(schedule: sched, now: now, timerRunning: true, calendar: cal).isEmpty)
        var off = sched; off.enabled = false
        XCTAssertTrue(NotificationPlanner.trackReminders(schedule: off, now: now, timerRunning: false, calendar: cal).isEmpty)
    }

    func testLeaveReminderPlan() {
        let now = date("2026-10-22T07:00:00Z")
        var status = ReminderStatus(state: .due, deadline: date("2026-10-22T10:00:00Z"), deadlineLabel: "12 PM CET")
        status.hours = 2.5; status.date = "2026-10-21"
        let plan = NotificationPlanner.leaveReminders(status: status, now: now, notified: [])
        XCTAssertEqual(plan.count, 2)
        XCTAssertEqual(plan[0].fireDate, now.addingTimeInterval(3))
        XCTAssertEqual(plan[1].fireDate, date("2026-10-22T09:00:00Z"))
        XCTAssertTrue(plan[0].body.contains("2.5"))
        // Already notified: nothing new.
        let keys = Set(plan.map { String($0.id.dropFirst(NotificationPlanner.leavePrefix.count)) })
        XCTAssertTrue(NotificationPlanner.leaveReminders(status: status, now: now, notified: keys).isEmpty)
        // Not due, or deadline passed: nothing.
        XCTAssertTrue(NotificationPlanner.leaveReminders(status: ReminderStatus(state: .ok, deadline: nil, deadlineLabel: nil), now: now, notified: []).isEmpty)
        XCTAssertTrue(NotificationPlanner.leaveReminders(status: status, now: date("2026-10-22T11:00:00Z"), notified: []).isEmpty)
    }

    func testHourBeforeNeverFiresInThePast() {
        let now = date("2026-10-22T09:40:00Z")
        let status = ReminderStatus(state: .due, deadline: date("2026-10-22T10:00:00Z"), deadlineLabel: "x")
        let plan = NotificationPlanner.leaveReminders(status: status, now: now, notified: [])
        XCTAssertTrue(plan.allSatisfy { $0.fireDate > now })
    }
}

final class TimerSnapshotTests: XCTestCase {
    func testStopAndStartTransitions() {
        let cal = Calendar.current
        let day = cal.startOfDay(for: Date())
        let t0 = day.addingTimeInterval(9 * 3600)
        var s = TimerSnapshot(); s.connected = true; s.dayStart = day; s.completedToday = 1800
        let last = TimerSnapshot.Last(workspaceId: 1, description: "Docs", projectId: 2, projectName: "P", projectColor: "#fff", tagIds: [], billable: false)
        s = s.started(id: 42, from: last, at: t0)
        XCTAssertEqual(s.running?.id, 42)
        XCTAssertEqual(s.todayTotal(now: t0.addingTimeInterval(600)), 2400)
        XCTAssertEqual(s.todayAnchor(now: t0.addingTimeInterval(600)), t0.addingTimeInterval(-1800))
        let stopped = s.stopped(at: t0.addingTimeInterval(3600))
        XCTAssertNil(stopped.running)
        XCTAssertEqual(stopped.completedToday, 1800 + 3600)
    }

    func testRolloverIgnoresYesterdaysTotal() {
        var s = TimerSnapshot(); s.completedToday = 5000
        s.dayStart = Calendar.current.startOfDay(for: Date().addingTimeInterval(-86400))
        XCTAssertEqual(s.effectiveCompleted(), 0)
    }

    func testSharedStoreRoundTrip() {
        let d = UserDefaults(suiteName: "tt.tests.snap.\(UUID().uuidString)")!
        var s = TimerSnapshot(); s.connected = true; s.completedToday = 99
        SharedStore.save(s, defaults: d)
        XCTAssertEqual(SharedStore.load(defaults: d).completedToday, 99)
    }
}
