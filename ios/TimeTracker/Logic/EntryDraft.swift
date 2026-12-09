import Foundation
import TimeTrackerCore

/// Form state for the timer screen (start now) and the entry editor (manual / edit).
struct EntryDraft: Equatable {
    var description = ""
    var projectId: Int?
    var tagIds: [Int] = []
    var billable = false
    var start = Date()
    var stop = Date()
    /// Editor only: when false the entry is (still) running and `stop` is ignored.
    var hasStop = true
}

enum DraftError: Error, Equatable, LocalizedError {
    case stopBeforeStart, tooLong, futureStart
    var errorDescription: String? {
        switch self {
        case .stopBeforeStart: return "The end time must be after the start time."
        case .tooLong: return "An entry can be at most 24 hours long."
        case .futureStart: return "The start time can't be in the future."
        }
    }
}

/// Validation and conversion for the manual-entry / edit form.
struct EntryEditorModel: Equatable {
    var draft: EntryDraft
    var original: TTTimeEntry?
    var workspaceId: Int
    /// Duration text typed instead of picking an end time (`1:30`, `45m`, `1.5`); overrides `draft.stop` when valid.
    var durationText = ""

    init(workspaceId: Int, original: TTTimeEntry? = nil, now: Date = Date()) {
        self.workspaceId = workspaceId
        self.original = original
        if let e = original {
            draft = EntryDraft(description: e.description, projectId: e.projectId, tagIds: e.tagIds, billable: e.billable,
                               start: e.start, stop: e.stop ?? now, hasStop: !e.isRunning)
        } else {
            let hourAgo = now.addingTimeInterval(-3600)
            draft = EntryDraft(start: hourAgo, stop: now, hasStop: true)
        }
    }

    var isEditing: Bool { original != nil }

    var parsedDuration: Int? { durationText.isEmpty ? nil : DurationFormat.parse(durationText) }

    /// The effective end of the entry (nil while running).
    var effectiveStop: Date? {
        guard draft.hasStop else { return nil }
        if let d = parsedDuration { return draft.start.addingTimeInterval(TimeInterval(d)) }
        return draft.stop
    }

    func validate(now: Date = Date()) -> DraftError? {
        if draft.start > now.addingTimeInterval(60) && !(isEditing && original?.start == draft.start) { return .futureStart }
        guard let stop = effectiveStop else { return nil }
        if stop <= draft.start { return .stopBeforeStart }
        if stop.timeIntervalSince(draft.start) > 24 * 3600 { return .tooLong }
        return nil
    }

    func newEntry() -> NewEntry {
        NewEntry(workspaceId: workspaceId, description: draft.description, projectId: draft.projectId,
                 tagIds: draft.tagIds, billable: draft.billable, start: draft.start, stop: effectiveStop)
    }

    /// Only the fields the user changed.
    func patch() -> EntryPatch? {
        guard let o = original else { return nil }
        var p = EntryPatch()
        if draft.description != o.description { p.description = draft.description }
        if draft.projectId != o.projectId { if let id = draft.projectId { p.projectId = id } else { p.clearProject = true } }
        if Set(draft.tagIds) != Set(o.tagIds) { p.tagIds = draft.tagIds }
        if draft.billable != o.billable { p.billable = draft.billable }
        if abs(draft.start.timeIntervalSince(o.start)) >= 1 { p.start = draft.start }
        if let stop = effectiveStop, o.stop == nil || abs(stop.timeIntervalSince(o.stop!)) >= 1 { p.stop = stop }
        return p
    }
}
