import Foundation
import TimeTrackerCore

struct DaySection: Identifiable, Equatable {
    var day: Date
    var entries: [TTTimeEntry]
    /// Seconds tracked on this day (entries are clipped to the day, a running entry counts up to `now`).
    var total: Int
    var id: Date { day }
}

/// Day / week grouping for the list and week screens. Pure so it can be unit tested.
enum EntryGrouping {
    static func sections(_ entries: [TTTimeEntry], calendar: Calendar = .current, now: Date = Date()) -> [DaySection] {
        let live = entries.filter { !$0.isDeleted }
        let grouped = Dictionary(grouping: live) { calendar.startOfDay(for: $0.start) }
        return grouped.keys.sorted(by: >).map { day in
            let list = grouped[day]!.sorted { $0.start > $1.start }
            let end = calendar.date(byAdding: .day, value: 1, to: day)!
            return DaySection(day: day, entries: list, total: Totals.seconds(of: live, from: day, to: end, now: now))
        }
    }

    static func total(on day: Date, entries: [TTTimeEntry], calendar: Calendar = .current, now: Date = Date()) -> Int {
        let start = calendar.startOfDay(for: day)
        return Totals.seconds(of: entries, from: start, to: calendar.date(byAdding: .day, value: 1, to: start)!, now: now)
    }

    static func dayTitle(_ day: Date, now: Date = Date(), calendar: Calendar = .current) -> String {
        if calendar.isDate(day, inSameDayAs: now) { return "Today" }
        if let y = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(day, inSameDayAs: y) { return "Yesterday" }
        let f = DateFormatter()
        f.calendar = calendar; f.timeZone = calendar.timeZone
        f.setLocalizedDateFormatFromTemplate(calendar.isDate(day, equalTo: now, toGranularity: .year) ? "EEEdMMM" : "EEEdMMMyyyy")
        return f.string(from: day)
    }

    /// The seven days of the week containing `date`; `firstWeekday` 1 = Sunday, 2 = Monday.
    static func weekDays(containing date: Date, firstWeekday: Int, calendar: Calendar = .current) -> [Date] {
        let start = Totals.startOfWeek(date, firstWeekday: firstWeekday, calendar: calendar)
        return (0..<7).compactMap { calendar.date(byAdding: .day, value: $0, to: start) }
    }

    static func weekTotals(entries: [TTTimeEntry], days: [Date], calendar: Calendar = .current, now: Date = Date()) -> [Int] {
        days.map { total(on: $0, entries: entries, calendar: calendar, now: now) }
    }
}
