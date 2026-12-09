import Foundation

public enum DurationFormat {
    /// `1:05:09`
    public static func hms(_ seconds: Int) -> String {
        let s = max(0, seconds)
        return String(format: "%d:%02d:%02d", s / 3600, (s % 3600) / 60, s % 60)
    }
    /// `1:05` (menu bar)
    public static func hm(_ seconds: Int) -> String {
        let s = max(0, seconds)
        return String(format: "%d:%02d", s / 3600, (s % 3600) / 60)
    }
    /// `1h 05m`, `42m`, `0m`
    public static func compact(_ seconds: Int) -> String {
        let s = max(0, seconds)
        let h = s / 3600, m = (s % 3600) / 60
        return h > 0 ? String(format: "%dh %02dm", h, m) : "\(m)m"
    }
    /// `1.25 h`
    public static func decimalHours(_ seconds: Int) -> String {
        String(format: "%.2f h", Double(max(0, seconds)) / 3600)
    }

    /// Parses what people type into a duration field. Returns seconds or nil.
    ///  - `1:30` -> 1h30m, `1:30:15` -> h:m:s, `0:45`
    ///  - `1h 30m`, `1h30`, `90m`, `45min`, `2 hours`, `30s`
    ///  - `1.5` / `1,5` (decimal) -> hours; a bare integer -> minutes (`90` = 90 minutes)
    public static func parse(_ input: String) -> Int? {
        let raw = input.trimmingCharacters(in: .whitespaces).lowercased()
        guard !raw.isEmpty else { return nil }
        if raw.contains(":") {
            let parts = raw.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
            guard parts.count <= 3 else { return nil }
            var nums: [Int] = []
            for p in parts {
                if p.isEmpty { nums.append(0); continue }
                guard let n = Int(p) else { return nil }
                nums.append(n)
            }
            if nums.count == 2 { return nums[0] * 3600 + nums[1] * 60 }
            return nums[0] * 3600 + nums[1] * 60 + nums[2]
        }
        if let n = Int(raw) { return n * 60 }
        let dec = raw.replacingOccurrences(of: ",", with: ".")
        if let d = Double(dec), dec.contains(".") { return Int((d * 3600).rounded()) }
        // unit form
        var total = 0.0
        var number = ""
        var unit = ""
        var sawAny = false
        var lastUnit: Character? = nil
        func flush() -> Bool {
            guard !number.isEmpty else { return unit.isEmpty }
            guard let v = Double(number.replacingOccurrences(of: ",", with: ".")) else { return false }
            let u = unit.trimmingCharacters(in: .whitespaces)
            switch u {
            case "h", "hr", "hrs", "hour", "hours": total += v * 3600; lastUnit = "h"
            case "m", "min", "mins", "minute", "minutes": total += v * 60; lastUnit = "m"
            case "s", "sec", "secs", "second", "seconds": total += v; lastUnit = "s"
            case "": // trailing bare number after "1h" means minutes ("1h30"), after "m" means seconds
                total += lastUnit == "m" ? v : v * 60
            default: return false
            }
            sawAny = true; number = ""; unit = ""
            return true
        }
        for ch in raw {
            if ch.isNumber || ch == "." || ch == "," {
                if !unit.isEmpty { if !flush() { return nil } }
                number.append(ch)
            } else if ch == " " {
                if !unit.isEmpty { if !flush() { return nil } }
            } else if ch.isLetter {
                unit.append(ch)
            } else { return nil }
        }
        if !flush() { return nil }
        return sawAny ? Int(total.rounded()) : nil
    }
}
