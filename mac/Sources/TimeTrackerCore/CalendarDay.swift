import Foundation

/// Time-grid calculations use elapsed time within the local day, including DST transitions.
public struct CalendarDay {
    public enum Edge { case move, start, end }

    public let span: DateInterval
    private let step: TimeInterval

    public init(containing date: Date, calendar: Calendar = .autoupdatingCurrent, minuteStep: Int = 15) {
        step = Double(max(1, minuteStep)) * 60
        span = calendar.dateInterval(of: .day, for: date)!
    }

    public func clipping(_ interval: DateInterval) -> DateInterval? {
        let start = max(span.start, interval.start)
        let end = min(span.end, interval.end)
        return end > start ? DateInterval(start: start, end: end) : nil
    }

    public func creation(from anchor: TimeInterval, to end: TimeInterval) -> DateInterval? {
        func boundary(_ seconds: TimeInterval) -> Date {
            span.start.addingTimeInterval(min(span.duration, max(0, snap(seconds))))
        }
        let first = boundary(anchor)
        let last = boundary(end)
        guard first != last else { return nil }
        return DateInterval(start: min(first, last), end: max(first, last))
    }

    public func adjust(_ interval: DateInterval, by seconds: TimeInterval, edge: Edge) -> DateInterval {
        // Preserve any pre-existing overlap with another day without expanding it.
        let lower = min(span.start, interval.start)
        let upper = max(span.end, interval.end)
        let delta = snap(seconds)
        let minimum = min(step, interval.duration)

        switch edge {
        case .move:
            let start = min(upper.addingTimeInterval(-interval.duration), max(lower, interval.start.addingTimeInterval(delta)))
            return DateInterval(start: start, duration: interval.duration)
        case .start:
            let start = min(interval.end.addingTimeInterval(-minimum), max(span.start, interval.start.addingTimeInterval(delta)))
            return DateInterval(start: start, end: interval.end)
        case .end:
            let end = min(span.end, max(max(span.start, interval.start.addingTimeInterval(minimum)), interval.end.addingTimeInterval(delta)))
            return DateInterval(start: interval.start, end: end)
        }
    }

    private func snap(_ seconds: TimeInterval) -> TimeInterval {
        (seconds / step).rounded() * step
    }
}
