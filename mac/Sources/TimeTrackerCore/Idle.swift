import Foundation

public enum SleepBehavior: String, Codable, CaseIterable, Sendable {
    /// Sleep (and screen lock) count as idle time; the user is asked what to do on return. Default.
    case treatAsIdle
    case ignore
    /// Stop the running timer when the Mac goes to sleep.
    case stopAtSleep
}

public enum IdleReason: String, Codable, Sendable { case inactivity, sleep, screenLock }

/// A span during which the user was away while a timer ran.
public struct IdlePeriod: Equatable, Sendable {
    public var start: Date
    public var end: Date
    public var reason: IdleReason
    public init(start: Date, end: Date, reason: IdleReason) { self.start = start; self.end = end; self.reason = reason }
    public var seconds: Int { max(0, Int(end.timeIntervalSince(start))) }
    public var minutes: Int { Int((Double(seconds) / 60).rounded()) }
}

public enum IdleAction: String, CaseIterable, Sendable {
    case keep, discard, discardAndContinue, startNewEntry
}

public enum IdleEvent: Equatable, Sendable {
    /// The user returned after being away at least the threshold: ask what to do.
    case returned(IdlePeriod)
    /// `SleepBehavior.stopAtSleep`: stop the running timer at this time.
    case stopTimer(at: Date)
}

/// Pure idle/sleep/lock state machine. The app feeds it raw signals; it returns events.
public struct IdleDetector: Sendable {
    public var thresholdSeconds: TimeInterval
    public var sleepBehavior: SleepBehavior
    public var enabled: Bool

    private var candidate: (start: Date, reason: IdleReason)?
    private var asleepSince: Date?
    private var lockedSince: Date?

    public init(thresholdMinutes: Int = 5, sleepBehavior: SleepBehavior = .treatAsIdle, enabled: Bool = true) {
        self.thresholdSeconds = TimeInterval(max(1, thresholdMinutes) * 60)
        self.sleepBehavior = sleepBehavior
        self.enabled = enabled
    }

    public var isAway: Bool { candidate != nil || asleepSince != nil || lockedSince != nil }

    private mutating func note(_ start: Date, _ reason: IdleReason) {
        if let c = candidate, c.start <= start { return }
        candidate = (start, reason)
    }

    /// Call periodically (every few seconds) with the system's seconds-since-last-input.
    public mutating func tick(now: Date, systemIdleSeconds: TimeInterval, timerStart: Date?) -> IdleEvent? {
        guard enabled else { candidate = nil; return nil }
        guard let timerStart else { if asleepSince == nil && lockedSince == nil { candidate = nil }; return nil }
        if asleepSince != nil || lockedSince != nil { return nil }   // wake/unlock will resolve it
        if systemIdleSeconds >= thresholdSeconds {
            note(now.addingTimeInterval(-systemIdleSeconds), .inactivity)
            return nil
        }
        // Input seen again: if we had an idle candidate that qualifies, report it.
        if let c = candidate {
            candidate = nil
            return resolve(start: c.start, end: now.addingTimeInterval(-systemIdleSeconds), reason: c.reason, timerStart: timerStart)
        }
        return nil
    }

    public mutating func willSleep(now: Date, timerRunning: Bool) -> IdleEvent? {
        asleepSince = now
        guard enabled, timerRunning else { return nil }
        if sleepBehavior == .stopAtSleep { return .stopTimer(at: candidate?.start ?? now) }
        return nil
    }

    public mutating func didWake(now: Date, timerStart: Date?) -> IdleEvent? {
        defer { asleepSince = nil }
        let since = asleepSince
        guard enabled, sleepBehavior == .treatAsIdle, let since, let timerStart else {
            // Sleep ignored (or stopped): drop idle candidates that overlap it.
            if since != nil, sleepBehavior != .treatAsIdle { candidate = nil }
            return nil
        }
        let start = min(candidate?.start ?? since, since)
        candidate = nil
        // If the screen is still locked after wake, the lock span continues; report on unlock.
        if lockedSince != nil { note(start, .sleep); return nil }
        return resolve(start: start, end: now, reason: .sleep, timerStart: timerStart)
    }

    public mutating func screenLocked(now: Date) { lockedSince = now }

    public mutating func screenUnlocked(now: Date, timerStart: Date?) -> IdleEvent? {
        let since = lockedSince
        lockedSince = nil
        guard enabled, let timerStart, let since else { return nil }
        if asleepSince != nil { return nil }
        if sleepBehavior == .ignore { candidate = nil; return nil }
        let start = min(candidate?.start ?? since, since)
        candidate = nil
        return resolve(start: start, end: now, reason: .screenLock, timerStart: timerStart)
    }

    private func resolve(start: Date, end: Date, reason: IdleReason, timerStart: Date) -> IdleEvent? {
        // Idle that began before the timer started doesn't count.
        let s = max(start, timerStart)
        guard end.timeIntervalSince(s) >= thresholdSeconds else { return nil }
        return .returned(IdlePeriod(start: s, end: end, reason: reason))
    }
}

/// The mutation an idle choice implies, independent of the network layer.
public enum PlannedOperation: Equatable, Sendable {
    case stop(id: Int, at: Date)
    case delete(id: Int)
    case create(NewEntry)   // stopped entry when `stop != nil`, otherwise a new running entry
}

public enum IdleResolver {
    public static let idleSuffix = " - Idle"

    public static func idleDescription(_ description: String) -> String {
        description.isEmpty ? "Idle" : description + idleSuffix
    }

    /// Plans for the running `entry` after the user chose `action` for `period` (returned at `now`).
    public static func plan(action: IdleAction, entry: TTTimeEntry, period: IdlePeriod, now: Date) -> [PlannedOperation] {
        let cutoff = period.start
        // Idle started at or before the entry began: stopping at cutoff would leave a zero/negative entry.
        let stopOps: [PlannedOperation] = cutoff <= entry.start ? [.delete(id: entry.id)] : [.stop(id: entry.id, at: cutoff)]
        switch action {
        case .keep:
            return []
        case .discard:
            return stopOps
        case .discardAndContinue:
            return stopOps + [.create(NewEntry(copying: entry, start: now))]
        case .startNewEntry:
            var idle = NewEntry(copying: entry, start: cutoff, stop: now)
            idle.description = idleDescription(entry.description)
            return stopOps + [.create(idle), .create(NewEntry(copying: entry, start: now))]
        }
    }
}
