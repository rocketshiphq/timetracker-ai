import AppKit
import Foundation
import TimeTrackerCore

@MainActor
final class PomodoroController: ObservableObject {
    @Published private(set) var phase: PomodoroPhase = .idle
    @Published private(set) var remaining: TimeInterval = 0
    private var machine = PomodoroMachine()
    private var timer: Timer?
    private var focusDraft = DraftEntry()
    private var trackedEntryID: Int?
    private let store: TrackerStore
    private let settings: AppSettings

    init(store: TrackerStore, settings: AppSettings) { self.store = store; self.settings = settings }

    var isActive: Bool { phase != .idle }

    func start() {
        machine = PomodoroMachine(config: settings.pomodoroConfig)
        trackedEntryID = store.current?.id
        focusDraft = store.timerDraft
        if let cur = store.current {
            focusDraft = DraftEntry(description: cur.description, projectId: cur.projectId, tagIds: cur.tagIds)
        } else if focusDraft.projectId == nil, let last = store.latestStopped {
            focusDraft = DraftEntry(description: last.description, projectId: last.projectId, tagIds: last.tagIds)
        }
        run(machine.start(now: Date(), entryAlreadyRunning: trackedEntryID != nil))
        guard trackedEntryID != nil else { return }
        startTimer()
        sync()
    }

    func stop() {
        run(machine.stop())
        timer?.invalidate(); timer = nil
        sync()
    }

    /// Skip to the next phase (start break / start focus).
    func advance() { run(machine.advance(now: Date())); sync() }

    private func startTimer() {
        timer?.invalidate()
        let t = Timer(timeInterval: 1, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.tick() } }
        RunLoop.main.add(t, forMode: .common)
        timer = t
    }

    private func tick() {
        run(machine.tick(now: Date()))
        sync()
    }

    private func sync() {
        phase = machine.phase
        remaining = machine.remaining(now: Date()) ?? 0
        if phase == .idle { timer?.invalidate(); timer = nil }
    }

    private func run(_ effects: [PomodoroEffect]) {
        for fx in effects {
            switch fx {
            case .startFocusEntry: trackedEntryID = store.startTimer(focusDraft)
            case .stopEntry:
                if let id = trackedEntryID, let cur = store.activeTimer(id: id) {
                    if cur.description != "Break" { focusDraft = DraftEntry(description: cur.description, projectId: cur.projectId, tagIds: cur.tagIds) }
                    store.stopTimer(id: id)
                }
                trackedEntryID = nil
            case .startBreakEntry:
                if let project = focusDraft.projectId {
                    trackedEntryID = store.startTimer(DraftEntry(description: "Break", projectId: project), billable: false)
                }
            case .playSound: if settings.data.pomodoroSounds { NSSound(named: "Glass")?.play() }
            case .notifyFocusComplete:
                Notifier.shared.post(title: "Focus session complete", body: "Time for a \(settings.data.pomodoroBreakMinutes) minute break.", category: Notifier.Category.pomodoro, sound: false)
            case .notifyBreakComplete:
                Notifier.shared.post(title: "Break is over", body: "Ready for the next focus session?", category: Notifier.Category.pomodoro, sound: false)
            }
        }
    }
}
