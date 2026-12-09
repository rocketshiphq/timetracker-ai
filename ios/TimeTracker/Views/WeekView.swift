import Charts
import SwiftUI
import TimeTrackerCore

struct WeekView: View {
    @EnvironmentObject var model: AppModel
    @State private var anchor = Date()
    @State private var selected: Date?
    @State private var editing: TTTimeEntry?

    private var days: [Date] { EntryGrouping.weekDays(containing: anchor, firstWeekday: model.firstWeekday) }

    var body: some View {
        NavigationStack {
            TimelineView(.periodic(from: .now, by: 30)) { ctx in
                let totals = EntryGrouping.weekTotals(entries: model.entries, days: days, now: ctx.date)
                List {
                    Section {
                        header(total: totals.reduce(0, +))
                        chart(totals: totals)
                    }
                    Section("Days") {
                        ForEach(Array(days.enumerated()), id: \.offset) { i, day in
                            dayRow(day, seconds: totals[i], now: ctx.date)
                        }
                    }
                    if let day = selected {
                        let list = EntryGrouping.sections(model.entries, now: ctx.date).first { Calendar.current.isDate($0.day, inSameDayAs: day) }
                        Section(EntryGrouping.dayTitle(day, now: ctx.date)) {
                            if let list {
                                ForEach(list.entries) { e in EntryRow(entry: e, now: ctx.date).onTapGesture { editing = e } }
                            } else {
                                Text("Nothing tracked").foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }
            .navigationTitle("Week")
            .refreshable { await model.refresh() }
            .task(id: anchor) {
                if let first = days.first { await model.loadRange(from: first, to: first.addingTimeInterval(8 * 86400)) }
            }
            .sheet(item: $editing) { e in EntryEditorView(entry: e) }
        }
    }

    private func header(total: Int) -> some View {
        HStack {
            Button { shift(-1) } label: { Image(systemName: "chevron.left") }.buttonStyle(.borderless).accessibilityLabel("Previous week")
            Spacer()
            VStack {
                Text(weekTitle).font(.headline)
                Text(DurationFormat.hms(total)).font(.title3.monospacedDigit()).foregroundStyle(Color.brand).accessibilityIdentifier("weekTotal")
            }
            Spacer()
            Button { shift(1) } label: { Image(systemName: "chevron.right") }.buttonStyle(.borderless).accessibilityLabel("Next week")
        }
    }

    private func chart(totals: [Int]) -> some View {
        Chart {
            ForEach(Array(days.enumerated()), id: \.offset) { i, day in
                BarMark(x: .value("Day", day, unit: .day), y: .value("Hours", Double(totals[i]) / 3600))
                    .foregroundStyle(Calendar.current.isDateInToday(day) ? Color.brand : Color.brand.opacity(0.55))
                    .cornerRadius(4)
                    .annotation(position: .top) {
                        if totals[i] > 0 { Text(String(format: "%.1f", Double(totals[i]) / 3600)).font(.caption2).foregroundStyle(.secondary) }
                    }
            }
        }
        .chartXAxis { AxisMarks(values: .stride(by: .day)) { _ in AxisValueLabel(format: .dateTime.weekday(.narrow)) } }
        .frame(height: 150)
    }

    private func dayRow(_ day: Date, seconds: Int, now: Date) -> some View {
        Button {
            selected = Calendar.current.isDate(selected ?? .distantPast, inSameDayAs: day) ? nil : day
        } label: {
            HStack {
                Text(day.formatted(.dateTime.weekday(.wide).day().month(.abbreviated)))
                    .foregroundStyle(Calendar.current.isDateInToday(day) ? Color.brand : .primary)
                Spacer()
                Text(DurationFormat.hms(seconds)).monospacedDigit().foregroundStyle(seconds == 0 ? .secondary : .primary)
                Image(systemName: "chevron.down").font(.caption).rotationEffect(.degrees(isSelected(day) ? 180 : 0)).foregroundStyle(.secondary)
            }
        }
        .buttonStyle(.plain)
    }

    private func isSelected(_ day: Date) -> Bool { selected.map { Calendar.current.isDate($0, inSameDayAs: day) } ?? false }

    private func shift(_ weeks: Int) {
        anchor = Calendar.current.date(byAdding: .weekOfYear, value: weeks, to: anchor) ?? anchor
        selected = nil
    }

    private var weekTitle: String {
        guard let a = days.first, let b = days.last else { return "" }
        let f = Date.FormatStyle().day().month(.abbreviated)
        return "\(a.formatted(f)) – \(b.formatted(f))"
    }
}
