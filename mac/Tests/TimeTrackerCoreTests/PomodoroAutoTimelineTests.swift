import XCTest
@testable import TimeTrackerCore

final class PomodoroTests: XCTestCase {
    let t0 = date("2026-10-22T08:00:00Z")

    func testFullCycleWithAutoBreak() {
        var m = PomodoroMachine(config: PomodoroConfig(focusMinutes: 25, breakMinutes: 5, autoStartBreak: true, autoStartFocus: false, trackBreaks: false))
        XCTAssertEqual(m.start(now: t0), [.startFocusEntry])
        XCTAssertEqual(m.phase, .focus)
        XCTAssertEqual(m.tick(now: t0.addingTimeInterval(24 * 60 + 59)), [])
        XCTAssertEqual(m.remaining(now: t0.addingTimeInterval(24 * 60)), 60)
        XCTAssertEqual(m.tick(now: t0.addingTimeInterval(25 * 60)), [.playSound, .notifyFocusComplete, .stopEntry])
        XCTAssertEqual(m.phase, .onBreak); XCTAssertEqual(m.completedFocus, 1)
        XCTAssertEqual(m.tick(now: t0.addingTimeInterval(30 * 60)), [.playSound, .notifyBreakComplete])
        XCTAssertEqual(m.phase, .awaitingFocus)
        XCTAssertEqual(m.advance(now: t0.addingTimeInterval(31 * 60)), [.startFocusEntry])
        XCTAssertEqual(m.phase, .focus)
    }

    func testTrackBreaksAndAutoStartFocus() {
        var m = PomodoroMachine(config: PomodoroConfig(focusMinutes: 1, breakMinutes: 1, autoStartBreak: true, autoStartFocus: true, trackBreaks: true))
        _ = m.start(now: t0, entryAlreadyRunning: true)
        XCTAssertEqual(m.tick(now: t0.addingTimeInterval(60)), [.playSound, .notifyFocusComplete, .stopEntry, .startBreakEntry])
        XCTAssertEqual(m.tick(now: t0.addingTimeInterval(120)), [.playSound, .notifyBreakComplete, .stopEntry, .startFocusEntry])
        XCTAssertEqual(m.phase, .focus)
        XCTAssertEqual(m.phaseStart, t0.addingTimeInterval(120))
    }

    func testManualBreakWhenAutoStartOff() {
        var m = PomodoroMachine(config: PomodoroConfig(focusMinutes: 1, breakMinutes: 1, autoStartBreak: false))
        _ = m.start(now: t0)
        _ = m.tick(now: t0.addingTimeInterval(60))
        XCTAssertEqual(m.phase, .awaitingBreak)
        XCTAssertEqual(m.tick(now: t0.addingTimeInterval(500)), [])
        XCTAssertEqual(m.advance(now: t0.addingTimeInterval(600)), [])
        XCTAssertEqual(m.phase, .onBreak)
    }

    func testSkipFocusAndStop() {
        var m = PomodoroMachine(config: PomodoroConfig())
        _ = m.start(now: t0)
        XCTAssertEqual(m.advance(now: t0.addingTimeInterval(10)), [.stopEntry])
        XCTAssertEqual(m.phase, .onBreak)
        XCTAssertEqual(m.stop(), [])
        XCTAssertEqual(m.phase, .idle)
        _ = m.start(now: t0)
        XCTAssertEqual(m.stop(), [.stopEntry])
    }

    func testLateTickKeepsPhaseBoundariesExact() {
        var m = PomodoroMachine(config: PomodoroConfig(focusMinutes: 25, breakMinutes: 5))
        _ = m.start(now: t0)
        _ = m.tick(now: t0.addingTimeInterval(25 * 60 + 20))     // woke 20 s late
        XCTAssertEqual(m.phaseStart, t0.addingTimeInterval(25 * 60))
    }
}

final class AutoTrackerTests: XCTestCase {
    let rules = [AutoTrackRule(keyword: "Figma", projectId: 1, description: "Design"),
                 AutoTrackRule(keyword: "jira", projectId: 2, description: "Tickets")]

    func testMatchesAppNameOrTitleCaseInsensitive() {
        XCTAssertEqual(AutoTracker.match(appName: "Figma", windowTitle: nil, rules: rules)?.projectId, 1)
        XCTAssertEqual(AutoTracker.match(appName: "Safari", windowTitle: "ABC-12 - JIRA board", rules: rules)?.projectId, 2)
        XCTAssertNil(AutoTracker.match(appName: "Notes", windowTitle: "Shopping", rules: rules))
        XCTAssertNil(AutoTracker.match(appName: "Notes", windowTitle: nil, rules: [AutoTrackRule(keyword: "  ")]))
    }

    func testGateCooldownAndRunningTimer() {
        var g = AutoTrackGate(cooldown: 600)
        let t = Date()
        XCTAssertFalse(g.shouldSuggest(rules[0], now: t, timerRunning: true))
        XCTAssertTrue(g.shouldSuggest(rules[0], now: t, timerRunning: false))
        XCTAssertFalse(g.shouldSuggest(rules[0], now: t.addingTimeInterval(300), timerRunning: false))
        XCTAssertTrue(g.shouldSuggest(rules[1], now: t.addingTimeInterval(300), timerRunning: false))
        XCTAssertTrue(g.shouldSuggest(rules[0], now: t.addingTimeInterval(601), timerRunning: false))
    }

    func testRuleListRoundTripThroughPreferences() {
        let json = AutoTrackRule.encodeList(rules)
        XCTAssertEqual(AutoTrackRule.decodeList(json), rules)
    }
}

final class TimelineTests: XCTestCase {
    let t0 = date("2026-10-22T08:00:00Z")
    func s(_ sec: Double, _ app: String, _ title: String? = nil) -> ActivitySample { ActivitySample(time: t0.addingTimeInterval(sec), app: app, title: title) }

    func testMergesConsecutiveSamplesAndSplitsOnAppChange() {
        let segs = Timeline.aggregate([s(0, "Xcode", "A"), s(30, "Xcode", "B"), s(60, "Xcode", "A"), s(90, "Slack"), s(120, "Xcode")])
        XCTAssertEqual(segs.map(\.app), ["Xcode", "Slack", "Xcode"])
        XCTAssertEqual(segs[0].seconds, 90); XCTAssertEqual(segs[0].titles, ["A", "B"])
        XCTAssertEqual(segs[1].seconds, 30)
        XCTAssertEqual(segs[2].seconds, 30)
    }

    func testGapEndsSegment() {
        let segs = Timeline.aggregate([s(0, "Xcode"), s(30, "Xcode"), s(3600, "Xcode")])
        XCTAssertEqual(segs.count, 2)
        XCTAssertEqual(segs[0].seconds, 60); XCTAssertEqual(segs[1].start, t0.addingTimeInterval(3600))
    }

    func testTotalsAndDescriptionForSelectedSpan() {
        let segs = Timeline.aggregate([s(0, "Xcode", "TimeTracker"), s(30, "Xcode", "TimeTracker"), s(60, "Slack", "#general"), s(90, "Xcode", "Docs")])
        let totals = Timeline.appTotals(segs, from: t0, to: t0.addingTimeInterval(120))
        XCTAssertEqual(totals.first?.app, "Xcode"); XCTAssertEqual(totals.first?.seconds, 90)
        XCTAssertEqual(Timeline.suggestedDescription(segs, from: t0, to: t0.addingTimeInterval(120)), "Xcode - TimeTracker")
        XCTAssertEqual(Timeline.suggestedDescription([], from: t0, to: t0), "")
    }

    func testPruneKeeps14Days() {
        let now = t0
        let old = ActivitySample(time: now.addingTimeInterval(-15 * 86400), app: "Old")
        let recent = ActivitySample(time: now.addingTimeInterval(-13 * 86400), app: "New")
        XCTAssertEqual(Timeline.prune([old, recent], now: now).map(\.app), ["New"])
    }

    func testStorePersistsAndPrunes() {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("tt-timeline-\(UUID().uuidString)/samples.jsonl")
        defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        let store = TimelineStore(fileURL: url)
        store.append(ActivitySample(time: t0.addingTimeInterval(-20 * 86400), app: "Old"))
        store.append(ActivitySample(time: t0, app: "Xcode", title: "T"))
        XCTAssertEqual(TimelineStore(fileURL: url).all().count, 2)
        store.prune(now: t0)
        XCTAssertEqual(TimelineStore(fileURL: url).all().map(\.app), ["Xcode"])
        store.clear()
        XCTAssertTrue(TimelineStore(fileURL: url).all().isEmpty)
    }
}
