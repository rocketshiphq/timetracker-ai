import XCTest
@testable import TimeTrackerCore

final class RemindersTests: XCTestCase {
    let cal = gregorian("Europe/Madrid")
    func local(_ y: Int, _ m: Int, _ d: Int, _ h: Int, _ min: Int = 0) -> Date {
        cal.date(from: DateComponents(year: y, month: m, day: d, hour: h, minute: min))!
    }

    func testNextFireWithinWorkingHours() {
        let s = TrackReminderSchedule(enabled: true, intervalMinutes: 60, from: "09:00", to: "17:00", weekdays: [1, 2, 3, 4, 5])
        // Thursday 22 Oct 2026
        XCTAssertEqual(s.nextFire(after: local(2026, 10, 22, 8, 30), calendar: cal), local(2026, 10, 22, 9))
        XCTAssertEqual(s.nextFire(after: local(2026, 10, 22, 9), calendar: cal), local(2026, 10, 22, 10))
        XCTAssertEqual(s.nextFire(after: local(2026, 10, 22, 16, 59), calendar: cal), local(2026, 10, 22, 17))
        XCTAssertEqual(s.nextFire(after: local(2026, 10, 22, 17), calendar: cal), local(2026, 10, 23, 9))
    }

    func testWeekendSkipsToMonday() {
        let s = TrackReminderSchedule(enabled: true, intervalMinutes: 30, from: "09:00", to: "17:00", weekdays: [1, 2, 3, 4, 5])
        XCTAssertEqual(s.nextFire(after: local(2026, 10, 23, 17, 30), calendar: cal), local(2026, 10, 26, 9))   // Fri evening -> Mon
        XCTAssertEqual(s.nextFire(after: local(2026, 10, 24, 12), calendar: cal), local(2026, 10, 26, 9))       // Saturday
    }

    func testDisabledOrEmptyWeekdays() {
        XCTAssertNil(TrackReminderSchedule(enabled: false).nextFire(after: Date(), calendar: cal))
        XCTAssertNil(TrackReminderSchedule(enabled: true, weekdays: []).nextFire(after: Date(), calendar: cal))
    }

    func testIsoWeekday() {
        XCTAssertEqual(TrackReminderSchedule.isoWeekday(local(2026, 10, 25, 12), calendar: cal), 7)   // Sunday
        XCTAssertEqual(TrackReminderSchedule.isoWeekday(local(2026, 10, 26, 12), calendar: cal), 1)   // Monday
    }

    func testShouldNotifyRules() {
        let s = TrackReminderSchedule(enabled: true, intervalMinutes: 60, from: "09:00", to: "17:00", weekdays: [1, 2, 3, 4, 5])
        let now = local(2026, 10, 22, 11)
        XCTAssertTrue(s.shouldNotify(now: now, timerRunning: false, lastNotified: nil, calendar: cal))
        XCTAssertFalse(s.shouldNotify(now: now, timerRunning: true, lastNotified: nil, calendar: cal))
        XCTAssertFalse(s.shouldNotify(now: now, timerRunning: false, lastNotified: now.addingTimeInterval(-600), calendar: cal))
        XCTAssertTrue(s.shouldNotify(now: now, timerRunning: false, lastNotified: now.addingTimeInterval(-3700), calendar: cal))
        XCTAssertFalse(s.shouldNotify(now: local(2026, 10, 22, 18), timerRunning: false, lastNotified: nil, calendar: cal))
        XCTAssertFalse(s.shouldNotify(now: local(2026, 10, 24, 11), timerRunning: false, lastNotified: nil, calendar: cal))
    }

    // MARK: leave policy deadline

    func testEuropeDeadlineIs12MadridNextWorkingDay() {
        let eu = LeaveDeadline.Region.europe
        // Workday Wednesday 21 Oct 2026 -> Thursday 22 Oct 12:00 CEST = 10:00Z (matches the backend sample)
        let wed = local(2026, 10, 21, 10)
        XCTAssertEqual(LeaveDeadline.deadline(forWorkday: wed, region: eu), date("2026-10-22T10:00:00Z"))
        XCTAssertEqual(eu.label, "12 PM CET")
    }

    func testIndiaDeadlineIs2PMIST() {
        let inCal = gregorian("Asia/Kolkata")
        let wed = inCal.date(from: DateComponents(year: 2026, month: 10, day: 21, hour: 10))!
        XCTAssertEqual(LeaveDeadline.deadline(forWorkday: wed, region: .india), date("2026-10-22T08:30:00Z"))   // 14:00 IST
        XCTAssertEqual(LeaveDeadline.Region.india.label, "2 PM IST")
        XCTAssertEqual(LeaveDeadline.Region.forTimeZone("Asia/Kolkata"), .india)
        XCTAssertEqual(LeaveDeadline.Region.forTimeZone("Europe/Madrid"), .europe)
    }

    func testFridayWorkdayDeadlineIsMonday() {
        let fri = local(2026, 10, 23, 10)
        XCTAssertEqual(LeaveDeadline.deadline(forWorkday: fri, region: .europe), date("2026-10-26T11:00:00Z"))   // Mon 12:00 CET (DST ended Oct 25)
        let inCal = gregorian("Asia/Kolkata")
        XCTAssertEqual(LeaveDeadline.deadline(forWorkday: inCal.date(from: DateComponents(year: 2026, month: 10, day: 23, hour: 9))!, region: .india),
                       date("2026-10-26T08:30:00Z"))
    }

    func testLeaveDatesAreSkipped() {
        let thu = local(2026, 10, 22, 10)
        // Fri 23 is leave -> deadline moves to Monday 26.
        XCTAssertEqual(LeaveDeadline.deadline(forWorkday: thu, region: .europe, leaveDates: ["2026-10-23"]), date("2026-10-26T11:00:00Z"))
    }

    func testPreviousWorkingDaySkipsWeekendAndLeave() {
        let mon = local(2026, 10, 26, 9)
        XCTAssertEqual(LeaveDeadline.dateKey(LeaveDeadline.previousWorkingDay(before: mon, region: .europe), calendar: gregorian("Europe/Madrid")), "2026-10-23")
        XCTAssertEqual(LeaveDeadline.dateKey(LeaveDeadline.previousWorkingDay(before: mon, region: .europe, leaveDates: ["2026-10-23"]), calendar: gregorian("Europe/Madrid")), "2026-10-22")
        let sat = local(2026, 10, 24, 9)
        XCTAssertEqual(LeaveDeadline.dateKey(LeaveDeadline.previousWorkingDay(before: sat, region: .europe), calendar: gregorian("Europe/Madrid")), "2026-10-23")
    }

    // MARK: planner

    func status(_ state: ReminderStatus.State = .due, deadline: String = "2026-10-22T10:00:00Z") -> ReminderStatus {
        var s = ReminderStatus(state: state, deadline: date(deadline), deadlineLabel: "12 PM CET"); s.date = "2026-10-21"; s.hours = 1.5; return s
    }

    func testPlannerDueThenOneHourBeforeThenNothing() {
        let st = status()
        var seen = Set<String>()
        XCTAssertEqual(LeaveReminderPlanner.next(status: st, now: date("2026-10-22T07:00:00Z"), alreadyNotified: seen), .due)
        seen.insert(LeaveReminderPlanner.notificationKey(.due, status: st))
        XCTAssertNil(LeaveReminderPlanner.next(status: st, now: date("2026-10-22T08:30:00Z"), alreadyNotified: seen))
        XCTAssertEqual(LeaveReminderPlanner.next(status: st, now: date("2026-10-22T09:05:00Z"), alreadyNotified: seen), .oneHourBefore)
        seen.insert(LeaveReminderPlanner.notificationKey(.oneHourBefore, status: st))
        XCTAssertNil(LeaveReminderPlanner.next(status: st, now: date("2026-10-22T09:30:00Z"), alreadyNotified: seen))
    }

    func testPlannerIgnoresOtherStatesAndPastDeadline() {
        XCTAssertNil(LeaveReminderPlanner.next(status: status(.ok), now: date("2026-10-22T07:00:00Z"), alreadyNotified: []))
        XCTAssertNil(LeaveReminderPlanner.next(status: status(.onLeave), now: date("2026-10-22T07:00:00Z"), alreadyNotified: []))
        XCTAssertNil(LeaveReminderPlanner.next(status: status(.overdue), now: date("2026-10-22T11:00:00Z"), alreadyNotified: []))
        XCTAssertNil(LeaveReminderPlanner.next(status: status(), now: date("2026-10-22T10:30:00Z"), alreadyNotified: []))
    }

    func testPlannerMessageMentionsDeadlineLabel() {
        XCTAssertTrue(LeaveReminderPlanner.message(kind: .due, status: status()).body.contains("12 PM CET"))
        XCTAssertTrue(LeaveReminderPlanner.message(kind: .oneHourBefore, status: status()).body.contains("12 PM CET"))
    }
}
