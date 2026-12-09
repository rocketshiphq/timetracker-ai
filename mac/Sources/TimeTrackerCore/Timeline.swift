import Foundation

/// One observation of the frontmost window (recorded every ~30 s while Timeline is on).
public struct ActivitySample: Codable, Equatable, Sendable {
    public var time: Date
    public var app: String
    public var title: String?
    public init(time: Date, app: String, title: String? = nil) { self.time = time; self.app = app; self.title = title }
}

public struct TimelineSegment: Equatable, Identifiable, Sendable {
    public var start: Date
    public var end: Date
    public var app: String
    public var titles: [String]
    public var id: Date { start }
    public var seconds: Int { Int(end.timeIntervalSince(start)) }
}

public enum Timeline {
    /// Merge consecutive same-app samples into segments. A sample covers `interval` seconds; gaps longer
    /// than `gapTolerance` (Mac asleep, tracking off) end the current segment.
    public static func aggregate(_ samples: [ActivitySample], interval: TimeInterval = 30, gapTolerance: TimeInterval = 90) -> [TimelineSegment] {
        let sorted = samples.sorted { $0.time < $1.time }
        var out: [TimelineSegment] = []
        for (i, s) in sorted.enumerated() {
            let next = i + 1 < sorted.count ? sorted[i + 1].time : nil
            let coverEnd: Date
            if let next, next.timeIntervalSince(s.time) <= gapTolerance { coverEnd = next } else { coverEnd = s.time.addingTimeInterval(interval) }
            if var last = out.last, last.app == s.app, s.time.timeIntervalSince(last.end) <= 0.5 {
                last.end = coverEnd
                if let t = s.title, !t.isEmpty, !last.titles.contains(t) { last.titles.append(t) }
                out[out.count - 1] = last
            } else {
                out.append(TimelineSegment(start: s.time, end: coverEnd, app: s.app, titles: s.title.map { $0.isEmpty ? [] : [$0] } ?? []))
            }
        }
        return out
    }

    /// Seconds per app inside [from, to], busiest first.
    public static func appTotals(_ segments: [TimelineSegment], from: Date, to: Date) -> [(app: String, seconds: Int)] {
        var totals: [String: Int] = [:]
        for s in segments {
            let a = max(s.start, from), b = min(s.end, to)
            if b > a { totals[s.app, default: 0] += Int(b.timeIntervalSince(a)) }
        }
        return totals.map { (app: $0.key, seconds: $0.value) }.sorted { $0.seconds > $1.seconds }
    }

    /// A description for an entry created from a span: the most used app (and its most common title).
    public static func suggestedDescription(_ segments: [TimelineSegment], from: Date, to: Date) -> String {
        let totals = appTotals(segments, from: from, to: to)
        guard let top = totals.first else { return "" }
        let titles = segments.filter { $0.app == top.app && $0.end > from && $0.start < to }.flatMap(\.titles)
        if let t = titles.first { return "\(top.app) - \(t)" }
        return top.app
    }

    public static func prune(_ samples: [ActivitySample], keepDays: Int = 14, now: Date) -> [ActivitySample] {
        let cutoff = now.addingTimeInterval(-Double(keepDays) * 86400)
        return samples.filter { $0.time >= cutoff }
    }
}

/// Local-only JSON-lines store for samples (privacy: never leaves the Mac).
public final class TimelineStore: @unchecked Sendable {
    public let fileURL: URL
    private let lock = NSLock()
    private var samples: [ActivitySample] = []
    public init(fileURL: URL) {
        self.fileURL = fileURL
        if let data = try? Data(contentsOf: fileURL) {
            let dec = JSONDecoder(); dec.dateDecodingStrategy = .secondsSince1970
            samples = data.split(separator: UInt8(ascii: "\n")).compactMap { try? dec.decode(ActivitySample.self, from: Data($0)) }
        }
    }
    public func all() -> [ActivitySample] { lock.lock(); defer { lock.unlock() }; return samples }
    public func samples(from: Date, to: Date) -> [ActivitySample] { all().filter { $0.time >= from && $0.time < to } }

    public func append(_ s: ActivitySample, now: Date = Date()) {
        lock.lock(); defer { lock.unlock() }
        samples.append(s)
        let enc = JSONEncoder(); enc.dateEncodingStrategy = .secondsSince1970
        guard var line = try? enc.encode(s) else { return }
        line.append(UInt8(ascii: "\n"))
        try? FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let h = try? FileHandle(forWritingTo: fileURL) {
            defer { try? h.close() }
            _ = try? h.seekToEnd(); try? h.write(contentsOf: line)
        } else { try? line.write(to: fileURL) }
    }

    /// Drop samples older than 14 days and rewrite the file.
    public func prune(now: Date = Date()) {
        lock.lock(); defer { lock.unlock() }
        let kept = Timeline.prune(samples, now: now)
        guard kept.count != samples.count else { return }
        samples = kept
        let enc = JSONEncoder(); enc.dateEncodingStrategy = .secondsSince1970
        var data = Data()
        for s in kept { if let l = try? enc.encode(s) { data.append(l); data.append(UInt8(ascii: "\n")) } }
        try? data.write(to: fileURL, options: .atomic)
    }

    public func clear() {
        lock.lock(); defer { lock.unlock() }
        samples = []; try? FileManager.default.removeItem(at: fileURL)
    }
}
