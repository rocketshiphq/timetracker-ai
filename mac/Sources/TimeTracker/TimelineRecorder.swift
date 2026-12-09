import AppKit
import ApplicationServices
import Foundation
import TimeTrackerCore

/// Opt-in, local-only: samples the frontmost app (and window title when Accessibility allows) every 30 s.
@MainActor
final class TimelineRecorder {
    let store: TimelineStore
    private let settings: AppSettings
    private var timer: Timer?
    private var locked = false
    var onSample: ((ActivitySample) -> Void)?
    static let interval: TimeInterval = 30

    init(settings: AppSettings) {
        self.settings = settings
        store = TimelineStore(fileURL: TrackerStore.supportDirectory.appendingPathComponent("timeline.jsonl"))
        store.prune()
        let dn = DistributedNotificationCenter.default()
        dn.addObserver(forName: .init("com.apple.screenIsLocked"), object: nil, queue: .main) { [weak self] _ in MainActor.assumeIsolated { self?.locked = true } }
        dn.addObserver(forName: .init("com.apple.screenIsUnlocked"), object: nil, queue: .main) { [weak self] _ in MainActor.assumeIsolated { self?.locked = false } }
    }

    var enabled: Bool { settings.data.timelineEnabled || settings.data.autotrackerEnabled }

    func refresh() {
        timer?.invalidate(); timer = nil
        guard enabled else { return }
        let t = Timer(timeInterval: Self.interval, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.sampleNow() } }
        RunLoop.main.add(t, forMode: .common)
        timer = t
        sampleNow()
    }

    func sampleNow() {
        guard enabled, !locked, IdleMonitor.systemIdleSeconds() < 120,
              let app = NSWorkspace.shared.frontmostApplication, let name = app.localizedName,
              app.bundleIdentifier != Bundle.main.bundleIdentifier else { return }
        let sample = ActivitySample(time: Date(), app: name, title: Self.windowTitle(pid: app.processIdentifier))
        if settings.data.timelineEnabled { store.append(sample) }
        onSample?(sample)
    }

    static func windowTitle(pid: pid_t) -> String? {
        guard AXIsProcessTrusted() else { return nil }
        let appEl = AXUIElementCreateApplication(pid)
        var win: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &win) == .success, let win else { return nil }
        var title: CFTypeRef?
        guard AXUIElementCopyAttributeValue(win as! AXUIElement, kAXTitleAttribute as CFString, &title) == .success else { return nil }
        return (title as? String).flatMap { $0.isEmpty ? nil : String($0.prefix(200)) }
    }
}
