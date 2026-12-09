import XCTest
@testable import TimeTrackerCore

final class CalendarDayTests: XCTestCase {
    func testShortAndLongDaysUseElapsedTime() {
        let calendar = gregorian("Europe/Madrid")
        let spring = CalendarDay(containing: date("2026-03-29T12:00:00Z"), calendar: calendar)
        let fall = CalendarDay(containing: date("2026-10-25T12:00:00Z"), calendar: calendar)

        XCTAssertEqual(spring.span.duration, 23 * 3600)
        XCTAssertEqual(fall.span.duration, 25 * 3600)
        XCTAssertEqual(fall.span.start.addingTimeInterval(2 * 3600), date("2026-10-25T00:00:00Z"))
        XCTAssertEqual(fall.span.start.addingTimeInterval(3 * 3600), date("2026-10-25T01:00:00Z"))
        XCTAssertEqual(spring.creation(from: 24 * 3600, to: 22.49 * 3600)?.end, spring.span.end)
        XCTAssertNil(spring.creation(from: -100, to: 40))
    }

    func testDetailedZoomSnapsToChosenMinute() {
        let day = CalendarDay(containing: date("2026-09-03T12:00:00Z"), calendar: gregorian("UTC"), minuteStep: 1)
        let span = day.creation(from: 3 * 60 + 4, to: 23 * 60 + 1)!
        XCTAssertEqual(span.duration, 20 * 60)
        XCTAssertEqual(day.adjust(span, by: 65, edge: .start).duration, 19 * 60)
    }

    func testMoveClampsAtMidnightAndPreservesDuration() {
        let day = CalendarDay(containing: date("2026-09-03T12:00:00Z"), calendar: gregorian("UTC"))
        let span = DateInterval(start: date("2026-09-03T16:58:21Z"), duration: 5400)
        let moved = day.adjust(span, by: 20 * 3600, edge: .move)
        XCTAssertEqual(moved.start, date("2026-09-03T22:30:00Z"))
        XCTAssertEqual(moved.end, day.span.end)
        XCTAssertEqual(day.adjust(span, by: 8 * 60, edge: .move).start, date("2026-09-03T17:13:21Z"))
    }

    func testResizeKeepsTheOtherEndpointOfAnOvernightEntry() {
        let day = CalendarDay(containing: date("2026-09-03T12:00:00Z"), calendar: gregorian("UTC"))
        let span = DateInterval(start: date("2026-09-02T23:40:00Z"), end: date("2026-09-03T00:10:00Z"))
        XCTAssertEqual(day.clipping(span)?.start, day.span.start)
        let resized = day.adjust(span, by: -60 * 60, edge: .end)
        XCTAssertEqual(resized.start, span.start)
        XCTAssertEqual(resized.end, day.span.start)
    }
}
