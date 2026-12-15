import AppKit
import CoreGraphics
import Foundation
import TimeTrackerCore

/// Polls system idle time, sleep/wake and screen lock, feeds `IdleDetector`, and asks the user what to do.
@MainActor
final class IdleMonitor {
    private let store: TrackerStore
    private let settings: AppSettings
    private var detector = IdleDetector()
    private var detectorAccount: UUID?
    private var timer: Timer?
    private var presenting = false
    var onWake: (() -> Void)?

    init(store: TrackerStore, settings: AppSettings) { self.store = store; self.settings = settings }

    static func systemIdleSeconds() -> TimeInterval {
        let any = CGEventType(rawValue: ~0)!
        return CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: any)
    }

    func start() {
        let t = Timer(timeInterval: 5, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.tick() } }
        RunLoop.main.add(t, forMode: .common)
        timer = t
        let ws = NSWorkspace.shared.notificationCenter
        ws.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.willSleep() }
        }
        ws.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.didWake() }
        }
        let dn = DistributedNotificationCenter.default()
        dn.addObserver(forName: .init("com.apple.screenIsLocked"), object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.configure(); self?.detector.screenLocked(now: Date()) }
        }
        dn.addObserver(forName: .init("com.apple.screenIsUnlocked"), object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.configure()
                self.handle(self.detector.screenUnlocked(now: Date(), timerStart: self.store.current?.start))
            }
        }
    }

    private func configure() {
        if detectorAccount != store.accountGeneration {
            detector = IdleDetector()
            detectorAccount = store.accountGeneration
        }
        detector.thresholdSeconds = TimeInterval(max(1, settings.data.idleMinutes) * 60)
        detector.sleepBehavior = settings.data.sleepBehavior
        detector.enabled = settings.data.idleEnabled
    }

    func tick() {
        configure()
        handle(detector.tick(now: Date(), systemIdleSeconds: Self.systemIdleSeconds(), timerStart: store.current?.start))
    }

    private func willSleep() {
        configure()
        handle(detector.willSleep(now: Date(), timerRunning: store.current != nil))
    }

    private func didWake() {
        configure()
        onWake?()
        handle(detector.didWake(now: Date(), timerStart: store.current?.start))
    }

    func handle(_ event: IdleEvent?) {
        guard let event, !presenting else { return }
        switch event {
        case .stopTimer(let at):
            if store.stopCurrent(at: at) {
                Notifier.shared.post(title: "Timer stopped", body: "Your timer was stopped when your Mac went to sleep.")
            }
        case .returned(let period):
            guard let entry = store.current else { return }
            let account = store.accountGeneration
            presenting = true
            defer { presenting = false }
            let action = IdleDialog.ask(period: period, entry: entry)
            // The entry may have been stopped elsewhere while the dialog was open.
            guard account == store.accountGeneration, let live = store.activeTimer(id: entry.id) else { return }
            store.apply(plan: IdleResolver.plan(action: action, entry: live, period: period, now: Date()))
        }
    }
}

enum IdleDialog {
    static func format(_ d: Date) -> String {
        let f = DateFormatter(); f.timeStyle = .short; f.dateStyle = .none; return f.string(from: d)
    }

    @MainActor
    static func ask(period: IdlePeriod, entry: TTTimeEntry) -> IdleAction {
        let alert = NSAlert()
        alert.messageText = "You have been idle since \(format(period.start)) (\(DurationFormat.compact(period.seconds)))"
        let what = entry.description.isEmpty ? "Your timer" : "“\(entry.description)”"
        let why: String
        switch period.reason {
        case .inactivity: why = "No keyboard or mouse activity was detected."
        case .sleep: why = "Your Mac was asleep."
        case .screenLock: why = "Your screen was locked."
        }
        alert.informativeText = "\(why) \(what) kept running. What should happen to the idle time?"
        alert.alertStyle = .informational
        alert.addButton(withTitle: "Keep idle time")
        alert.addButton(withTitle: "Discard idle time")
        alert.addButton(withTitle: "Discard and continue")
        alert.addButton(withTitle: "Start new entry for idle time")
        NSApp.activate(ignoringOtherApps: true)
        switch alert.runModal() {
        case .alertSecondButtonReturn: return .discard
        case .alertThirdButtonReturn: return .discardAndContinue
        case NSApplication.ModalResponse(rawValue: 1003): return .startNewEntry
        default: return .keep
        }
    }
}
