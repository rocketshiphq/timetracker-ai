import XCTest
@testable import TimeTrackerCore

final class IdleTests: XCTestCase {
    let t0 = date("2026-10-22T08:00:00Z")
    func at(_ min: Double) -> Date { t0.addingTimeInterval(min * 60) }

    func testNoEventBelowThreshold() {
        var d = IdleDetector(thresholdMinutes: 5)
        XCTAssertNil(d.tick(now: at(10), systemIdleSeconds: 120, timerStart: t0))
        XCTAssertNil(d.tick(now: at(11), systemIdleSeconds: 5, timerStart: t0))
    }

    func testReturnAfterInactivityReportsIdleStart() {
        var d = IdleDetector(thresholdMinutes: 5)
        XCTAssertNil(d.tick(now: at(10), systemIdleSeconds: 6 * 60, timerStart: t0))     // idle since minute 4
        XCTAssertNil(d.tick(now: at(20), systemIdleSeconds: 16 * 60, timerStart: t0))
        let ev = d.tick(now: at(30), systemIdleSeconds: 2, timerStart: t0)
        XCTAssertEqual(ev, .returned(IdlePeriod(start: at(4), end: at(30).addingTimeInterval(-2), reason: .inactivity)))
        if case .returned(let p) = ev! { XCTAssertEqual(p.minutes, 26) }
        XCTAssertNil(d.tick(now: at(31), systemIdleSeconds: 3, timerStart: t0))          // reported once
    }

    func testNothingWithoutRunningTimer() {
        var d = IdleDetector(thresholdMinutes: 5)
        XCTAssertNil(d.tick(now: at(10), systemIdleSeconds: 600, timerStart: nil))
        XCTAssertNil(d.tick(now: at(20), systemIdleSeconds: 1, timerStart: nil))
    }

    func testDisabledDetector() {
        var d = IdleDetector(thresholdMinutes: 5, enabled: false)
        _ = d.tick(now: at(10), systemIdleSeconds: 600, timerStart: t0)
        XCTAssertNil(d.tick(now: at(20), systemIdleSeconds: 1, timerStart: t0))
    }

    func testIdleBeforeTimerStartIsClamped() {
        var d = IdleDetector(thresholdMinutes: 5)
        let timerStart = at(8)     // started at 08:08 while the user was already idle since 08:00
        XCTAssertNil(d.tick(now: at(10), systemIdleSeconds: 10 * 60, timerStart: timerStart))
        // Idle from 08:08 (timer start) to 08:11 is below the 5 min threshold: no prompt.
        XCTAssertNil(d.tick(now: at(11), systemIdleSeconds: 1, timerStart: timerStart))
    }

    func testSleepTreatedAsIdleByDefault() {
        var d = IdleDetector(thresholdMinutes: 5)
        XCTAssertNil(d.willSleep(now: at(10), timerRunning: true))
        let ev = d.didWake(now: at(70), timerStart: t0)
        XCTAssertEqual(ev, .returned(IdlePeriod(start: at(10), end: at(70), reason: .sleep)))
    }

    func testShortSleepBelowThresholdIgnored() {
        var d = IdleDetector(thresholdMinutes: 5)
        _ = d.willSleep(now: at(10), timerRunning: true)
        XCTAssertNil(d.didWake(now: at(12), timerStart: t0))
    }

    func testSleepIgnoreAndStopBehaviours() {
        var ignore = IdleDetector(thresholdMinutes: 5, sleepBehavior: .ignore)
        _ = ignore.willSleep(now: at(10), timerRunning: true)
        XCTAssertNil(ignore.didWake(now: at(70), timerStart: t0))

        var stop = IdleDetector(thresholdMinutes: 5, sleepBehavior: .stopAtSleep)
        XCTAssertEqual(stop.willSleep(now: at(10), timerRunning: true), .stopTimer(at: at(10)))
        XCTAssertNil(stop.willSleep(now: at(10), timerRunning: false))
        XCTAssertNil(stop.didWake(now: at(70), timerStart: t0))
    }

    func testInactivityBeforeSleepStartsTheIdlePeriodEarlier() {
        var d = IdleDetector(thresholdMinutes: 5)
        _ = d.tick(now: at(10), systemIdleSeconds: 6 * 60, timerStart: t0)   // idle since 08:04
        _ = d.willSleep(now: at(12), timerRunning: true)
        XCTAssertEqual(d.didWake(now: at(40), timerStart: t0), .returned(IdlePeriod(start: at(4), end: at(40), reason: .sleep)))
    }

    func testScreenLockUnlock() {
        var d = IdleDetector(thresholdMinutes: 5)
        d.screenLocked(now: at(10))
        XCTAssertNil(d.tick(now: at(20), systemIdleSeconds: 600, timerStart: t0))
        XCTAssertEqual(d.screenUnlocked(now: at(30), timerStart: t0), .returned(IdlePeriod(start: at(10), end: at(30), reason: .screenLock)))
        var ignore = IdleDetector(thresholdMinutes: 5, sleepBehavior: .ignore)
        ignore.screenLocked(now: at(10))
        XCTAssertNil(ignore.screenUnlocked(now: at(30), timerStart: t0))
    }

    // MARK: resolver

    let running = entry(id: 5, start: "2026-10-22T08:00:00Z", desc: "Design")
    var period: IdlePeriod { IdlePeriod(start: at(30), end: at(60), reason: .inactivity) }

    func testKeepDoesNothing() {
        XCTAssertEqual(IdleResolver.plan(action: .keep, entry: running, period: period, now: at(60)), [])
    }

    func testDiscardStopsAtIdleStart() {
        XCTAssertEqual(IdleResolver.plan(action: .discard, entry: running, period: period, now: at(60)), [.stop(id: 5, at: at(30))])
    }

    func testDiscardAndContinueRestartsNow() {
        let plan = IdleResolver.plan(action: .discardAndContinue, entry: running, period: period, now: at(60))
        XCTAssertEqual(plan.count, 2)
        XCTAssertEqual(plan[0], .stop(id: 5, at: at(30)))
        guard case .create(let n) = plan[1] else { return XCTFail() }
        XCTAssertEqual(n.description, "Design"); XCTAssertEqual(n.start, at(60)); XCTAssertNil(n.stop)
        XCTAssertEqual(n.projectId, 7); XCTAssertEqual(n.tagIds, [3]); XCTAssertTrue(n.billable)
    }

    func testSplitCreatesIdleEntryThenContinues() {
        let plan = IdleResolver.plan(action: .startNewEntry, entry: running, period: period, now: at(60))
        XCTAssertEqual(plan.count, 3)
        XCTAssertEqual(plan[0], .stop(id: 5, at: at(30)))
        guard case .create(let idle) = plan[1], case .create(let cont) = plan[2] else { return XCTFail() }
        XCTAssertEqual(idle.description, "Design - Idle"); XCTAssertEqual(idle.start, at(30)); XCTAssertEqual(idle.stop, at(60))
        XCTAssertEqual(cont.description, "Design"); XCTAssertEqual(cont.start, at(60)); XCTAssertNil(cont.stop)
    }

    func testIdleStartingBeforeEntryDeletesInsteadOfNegativeEntry() {
        let late = entry(id: 6, start: "2026-10-22T08:40:00Z")
        let plan = IdleResolver.plan(action: .discard, entry: late, period: IdlePeriod(start: at(30), end: at(60), reason: .sleep), now: at(60))
        XCTAssertEqual(plan, [.delete(id: 6)])
    }

    func testEmptyDescriptionIdleLabel() {
        XCTAssertEqual(IdleResolver.idleDescription(""), "Idle")
    }
}
