import Foundation

public struct PomodoroConfig: Equatable, Sendable {
    public var focusMinutes: Int
    public var breakMinutes: Int
    public var autoStartBreak: Bool
    public var autoStartFocus: Bool
    public var trackBreaks: Bool
    public init(focusMinutes: Int = 25, breakMinutes: Int = 5, autoStartBreak: Bool = true, autoStartFocus: Bool = false, trackBreaks: Bool = false) {
        self.focusMinutes = max(1, focusMinutes); self.breakMinutes = max(1, breakMinutes)
        self.autoStartBreak = autoStartBreak; self.autoStartFocus = autoStartFocus; self.trackBreaks = trackBreaks
    }
}

public enum PomodoroPhase: Equatable, Sendable {
    case idle, focus, awaitingBreak, onBreak, awaitingFocus
}

public enum PomodoroEffect: Equatable, Sendable {
    case notifyFocusComplete, notifyBreakComplete
    /// Start/continue the user's time entry (focus work).
    case startFocusEntry
    /// Stop the running focus entry.
    case stopEntry
    /// Create a "Break" entry (only when `trackBreaks`).
    case startBreakEntry
    case playSound
}

/// Focus/break interval state machine. Time is passed in; the controller calls `tick` about once per second.
public struct PomodoroMachine: Equatable, Sendable {
    public var config: PomodoroConfig
    public private(set) var phase: PomodoroPhase = .idle
    public private(set) var phaseStart: Date?
    public private(set) var completedFocus = 0

    public init(config: PomodoroConfig = PomodoroConfig()) { self.config = config }

    public var phaseDuration: TimeInterval? {
        switch phase {
        case .focus: return TimeInterval(config.focusMinutes * 60)
        case .onBreak: return TimeInterval(config.breakMinutes * 60)
        default: return nil
        }
    }

    public func remaining(now: Date) -> TimeInterval? {
        guard let d = phaseDuration, let s = phaseStart else { return nil }
        return max(0, d - now.timeIntervalSince(s))
    }

    /// Begin a focus interval. `entryAlreadyRunning` is true when the user's timer is already running.
    public mutating func start(now: Date, entryAlreadyRunning: Bool = false) -> [PomodoroEffect] {
        phase = .focus; phaseStart = now
        return entryAlreadyRunning ? [] : [.startFocusEntry]
    }

    public mutating func stop() -> [PomodoroEffect] {
        let wasActive = phase == .focus || phase == .onBreak && config.trackBreaks
        phase = .idle; phaseStart = nil
        return wasActive ? [.stopEntry] : []
    }

    /// Advance when the current interval has elapsed.
    public mutating func tick(now: Date) -> [PomodoroEffect] {
        guard let d = phaseDuration, let s = phaseStart, now.timeIntervalSince(s) >= d else { return [] }
        switch phase {
        case .focus:
            completedFocus += 1
            var fx: [PomodoroEffect] = [.playSound, .notifyFocusComplete, .stopEntry]
            if config.autoStartBreak {
                phase = .onBreak; phaseStart = s.addingTimeInterval(d)
                if config.trackBreaks { fx.append(.startBreakEntry) }
            } else { phase = .awaitingBreak; phaseStart = nil }
            return fx
        case .onBreak:
            var fx: [PomodoroEffect] = [.playSound, .notifyBreakComplete]
            if config.trackBreaks { fx.append(.stopEntry) }
            if config.autoStartFocus {
                phase = .focus; phaseStart = s.addingTimeInterval(d)
                fx.append(.startFocusEntry)
            } else { phase = .awaitingFocus; phaseStart = nil }
            return fx
        default:
            return []
        }
    }

    /// User action: move to the next phase now (start break / start focus / skip the current phase).
    public mutating func advance(now: Date) -> [PomodoroEffect] {
        switch phase {
        case .idle: return start(now: now)
        case .focus:
            var fx: [PomodoroEffect] = [.stopEntry]
            phase = .onBreak; phaseStart = now
            if config.trackBreaks { fx.append(.startBreakEntry) }
            return fx
        case .awaitingBreak:
            phase = .onBreak; phaseStart = now
            return config.trackBreaks ? [.startBreakEntry] : []
        case .onBreak:
            phase = .focus; phaseStart = now
            return (config.trackBreaks ? [PomodoroEffect.stopEntry] : []) + [.startFocusEntry]
        case .awaitingFocus:
            phase = .focus; phaseStart = now
            return [.startFocusEntry]
        }
    }
}
