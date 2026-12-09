import Foundation
import TimeTrackerCore

struct DescriptionSuggestion: Identifiable, Equatable {
    var description: String
    var projectId: Int?
    var tagIds: [Int]
    var billable: Bool
    var id: String { "\(description)|\(projectId ?? 0)" }
}

/// Autocomplete for the description field, built from entries the user already tracked (most recent first).
enum Suggestions {
    static func matching(_ text: String, in entries: [TTTimeEntry], limit: Int = 5) -> [DescriptionSuggestion] {
        let q = text.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return [] }
        var seen = Set<String>()
        var out: [DescriptionSuggestion] = []
        for e in entries.sorted(by: { $0.start > $1.start }) where !e.isDeleted && !e.description.isEmpty {
            guard e.description.localizedCaseInsensitiveContains(q), e.description.caseInsensitiveCompare(q) != .orderedSame || e.projectId != nil else { continue }
            let s = DescriptionSuggestion(description: e.description, projectId: e.projectId, tagIds: e.tagIds, billable: e.billable)
            if seen.insert(s.id).inserted { out.append(s) }
            if out.count >= limit { break }
        }
        return out
    }
}
