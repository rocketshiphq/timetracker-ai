import EventKit
import Foundation

struct CalendarEvent: Identifiable, Equatable {
    let id: String
    let title: String
    let start: Date
    let end: Date
    let calendar: String
}

/// Optional EventKit access to local calendars (nothing is uploaded; entries are created only on request).
@MainActor
final class CalendarService: ObservableObject {
    @Published private(set) var events: [CalendarEvent] = []
    @Published private(set) var authorized = false
    private let eventStore = EKEventStore()
    private var observer: NSObjectProtocol?
    private var timer: Timer?

    var status: EKAuthorizationStatus { EKEventStore.authorizationStatus(for: .event) }

    func enable() async {
        let granted: Bool
        if status == .fullAccess { granted = true }
        else { granted = (try? await eventStore.requestFullAccessToEvents()) ?? false }
        authorized = granted
        if granted { startObserving(); refresh() }
    }

    func disable() {
        timer?.invalidate(); timer = nil
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil; events = []
    }

    func configure(enabled: Bool) {
        if enabled {
            if status == .fullAccess { authorized = true; startObserving(); refresh() }
        } else { disable() }
    }

    private func startObserving() {
        guard observer == nil else { return }
        observer = NotificationCenter.default.addObserver(forName: .EKEventStoreChanged, object: eventStore, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.refresh() }
        }
        let t = Timer(timeInterval: 300, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.refresh() } }
        RunLoop.main.add(t, forMode: .common)
        timer = t
    }

    func refresh() {
        guard status == .fullAccess else { events = []; return }
        let cal = Calendar.current
        let start = cal.startOfDay(for: Date()), end = cal.date(byAdding: .day, value: 1, to: start)!
        let pred = eventStore.predicateForEvents(withStart: start, end: end, calendars: nil)
        events = eventStore.events(matching: pred)
            .filter { !$0.isAllDay && $0.status != .canceled }
            .sorted { $0.startDate < $1.startDate }
            .map { CalendarEvent(id: ($0.eventIdentifier ?? UUID().uuidString) + "\($0.startDate.timeIntervalSince1970)", title: $0.title ?? "Event",
                                 start: $0.startDate, end: $0.endDate, calendar: $0.calendar?.title ?? "") }
    }
}
