import CoreGraphics
import XCTest
@testable import TimeTrackerCore

final class StatusItemVisibilityTests: XCTestCase {
    // 14" MacBook Pro: 1512x982 points, notch roughly x 666...846 in the top 37 pt.
    let notched = StatusItemVisibility.Screen(
        frame: CGRect(x: 0, y: 0, width: 1512, height: 982),
        auxiliaryTopLeft: CGRect(x: 0, y: 945, width: 666, height: 37),
        auxiliaryTopRight: CGRect(x: 846, y: 945, width: 666, height: 37))
    let external = StatusItemVisibility.Screen(frame: CGRect(x: 1512, y: 0, width: 2560, height: 1440))

    func testVisibleRightOfNotch() {
        XCTAssertTrue(StatusItemVisibility.isVisible(buttonFrame: CGRect(x: 1200, y: 952, width: 30, height: 24),
                                                     windowOnScreen: true, screens: [notched]))
    }

    func testHiddenBehindNotch() {
        XCTAssertFalse(StatusItemVisibility.isVisible(buttonFrame: CGRect(x: 700, y: 952, width: 30, height: 24),
                                                      windowOnScreen: true, screens: [notched]))
    }

    func testPartlyUnderNotchEdgeCountsAsHidden() {
        XCTAssertFalse(StatusItemVisibility.isVisible(buttonFrame: CGRect(x: 830, y: 952, width: 40, height: 24),
                                                      windowOnScreen: true, screens: [notched]))
    }

    func testOffScreenOrNoWindow() {
        XCTAssertFalse(StatusItemVisibility.isVisible(buttonFrame: CGRect(x: -500, y: 952, width: 30, height: 24),
                                                      windowOnScreen: true, screens: [notched]))
        XCTAssertFalse(StatusItemVisibility.isVisible(buttonFrame: nil, windowOnScreen: true, screens: [notched]))
        XCTAssertFalse(StatusItemVisibility.isVisible(buttonFrame: CGRect(x: 1200, y: 952, width: 0, height: 0),
                                                      windowOnScreen: true, screens: [notched]))
    }

    func testOccludedWindowIsHidden() {
        XCTAssertFalse(StatusItemVisibility.isVisible(buttonFrame: CGRect(x: 1200, y: 952, width: 30, height: 24),
                                                      windowOnScreen: false, screens: [notched]))
    }

    func testExternalDisplayWithoutNotch() {
        XCTAssertTrue(StatusItemVisibility.isVisible(buttonFrame: CGRect(x: 3500, y: 1410, width: 30, height: 24),
                                                     windowOnScreen: true, screens: [notched, external]))
    }

    func testReopenPolicy() {
        XCTAssertEqual(ReopenPolicy.action(statusItemVisible: true, onboardingPending: false), .popover)
        XCTAssertEqual(ReopenPolicy.action(statusItemVisible: false, onboardingPending: false), .window)
        XCTAssertEqual(ReopenPolicy.action(statusItemVisible: true, onboardingPending: true), .window)
    }
}
