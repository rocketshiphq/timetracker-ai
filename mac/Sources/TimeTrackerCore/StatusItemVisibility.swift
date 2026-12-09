import CoreGraphics
import Foundation

/// Decides whether the menu bar status item can actually be seen and clicked.
///
/// macOS silently hides status items when the menu bar is full: on notched MacBooks they end up under the
/// camera housing, otherwise they are pushed off-screen or their window is not on screen at all. When that
/// happens the app must fall back to a normal window, or the user has no way to reach it.
/// Pure geometry so it can be unit-tested; the app passes in AppKit values.
public enum StatusItemVisibility {
    public struct Screen: Equatable {
        public var frame: CGRect
        /// The menu-bar strips left and right of the notch (NSScreen.auxiliaryTopLeftArea / RightArea), if any.
        public var auxiliaryTopLeft: CGRect?
        public var auxiliaryTopRight: CGRect?
        public init(frame: CGRect, auxiliaryTopLeft: CGRect? = nil, auxiliaryTopRight: CGRect? = nil) {
            self.frame = frame
            self.auxiliaryTopLeft = auxiliaryTopLeft
            self.auxiliaryTopRight = auxiliaryTopRight
        }

        /// The notch region in screen coordinates (the gap between the two auxiliary strips).
        public var notch: CGRect? {
            guard let l = auxiliaryTopLeft, let r = auxiliaryTopRight, r.minX > l.maxX else { return nil }
            return CGRect(x: l.maxX, y: min(l.minY, r.minY), width: r.minX - l.maxX, height: max(l.height, r.height))
        }
    }

    /// - Parameters:
    ///   - buttonFrame: the status button's window frame in screen coordinates (nil when there is no window).
    ///   - windowOnScreen: NSWindow.isVisible && occlusionState.contains(.visible).
    public static func isVisible(buttonFrame: CGRect?, windowOnScreen: Bool, screens: [Screen]) -> Bool {
        guard windowOnScreen, let f = buttonFrame, f.width >= 4, f.height >= 4 else { return false }
        let center = CGPoint(x: f.midX, y: f.midY)
        guard let screen = screens.first(where: { $0.frame.contains(center) }) else { return false }
        // Mostly inside the screen horizontally (items pushed off the edge are not clickable).
        let visible = f.intersection(screen.frame)
        guard visible.width >= f.width * 0.6 else { return false }
        if let notch = screen.notch, f.intersects(notch) {
            let hidden = f.intersection(notch).width
            if hidden >= f.width * 0.3 { return false }
        }
        return true
    }
}

/// What a relaunch (Spotlight, Launchpad, Finder, `open`) or the "show" shortcut should do.
public enum ReopenAction: Equatable {
    case popover
    case window
}

public enum ReopenPolicy {
    /// First launch and right after connecting always use the window (it carries the onboarding text);
    /// otherwise prefer the popover when the status item is really visible.
    public static func action(statusItemVisible: Bool, onboardingPending: Bool) -> ReopenAction {
        if onboardingPending { return .window }
        return statusItemVisible ? .popover : .window
    }
}
