import XCTest
@testable import TimeTrackerCore

final class DurationTests: XCTestCase {
    func testFormatting() {
        XCTAssertEqual(DurationFormat.hms(3909), "1:05:09")
        XCTAssertEqual(DurationFormat.hm(3909), "1:05")
        XCTAssertEqual(DurationFormat.hm(-5), "0:00")
        XCTAssertEqual(DurationFormat.compact(3900), "1h 05m")
        XCTAssertEqual(DurationFormat.compact(2520), "42m")
        XCTAssertEqual(DurationFormat.decimalHours(5400), "1.50 h")
        XCTAssertEqual(DurationFormat.hms(100 * 3600), "100:00:00")
    }

    func testParsing() {
        XCTAssertEqual(DurationFormat.parse("1:30"), 5400)
        XCTAssertEqual(DurationFormat.parse("0:45"), 2700)
        XCTAssertEqual(DurationFormat.parse("1:30:15"), 5415)
        XCTAssertEqual(DurationFormat.parse("1h 30m"), 5400)
        XCTAssertEqual(DurationFormat.parse("1h30"), 5400)
        XCTAssertEqual(DurationFormat.parse("90m"), 5400)
        XCTAssertEqual(DurationFormat.parse("45min"), 2700)
        XCTAssertEqual(DurationFormat.parse("2 hours"), 7200)
        XCTAssertEqual(DurationFormat.parse("30s"), 30)
        XCTAssertEqual(DurationFormat.parse("1.5"), 5400)
        XCTAssertEqual(DurationFormat.parse("1,5"), 5400)
        XCTAssertEqual(DurationFormat.parse("90"), 5400)
        XCTAssertEqual(DurationFormat.parse("  2h  "), 7200)
        XCTAssertNil(DurationFormat.parse(""))
        XCTAssertNil(DurationFormat.parse("abc"))
        XCTAssertNil(DurationFormat.parse("1:2:3:4"))
        XCTAssertNil(DurationFormat.parse("1x"))
    }

    func testRoundTrip() {
        for s in [0, 60, 3599, 3600, 45296] { XCTAssertEqual(DurationFormat.parse(DurationFormat.hms(s)), s) }
    }
}
