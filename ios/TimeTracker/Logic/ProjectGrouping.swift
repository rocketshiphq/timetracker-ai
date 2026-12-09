import Foundation
import TimeTrackerCore

struct ProjectGroup: Identifiable, Equatable {
    var clientName: String?
    var projects: [TTProject]
    var id: String { clientName ?? "" }
}

/// Groups projects by client for the picker (clients A-Z, "No client" last), filtered by a search string.
enum ProjectGrouping {
    static func groups(projects: [TTProject], clients: [TTClient], query: String = "") -> [ProjectGroup] {
        let names = Dictionary(uniqueKeysWithValues: clients.map { ($0.id, $0.name) })
        let q = query.trimmingCharacters(in: .whitespaces)
        let matching = projects.filter { $0.active != false }.filter { p in
            guard !q.isEmpty else { return true }
            let client = clientName(p, names)
            return p.name.localizedCaseInsensitiveContains(q) || (client?.localizedCaseInsensitiveContains(q) ?? false)
        }
        let byClient = Dictionary(grouping: matching) { clientName($0, names) }
        let keys = byClient.keys.sorted { a, b in
            switch (a, b) {
            case (nil, nil): return false
            case (nil, _): return false
            case (_, nil): return true
            case (let x?, let y?): return x.localizedCaseInsensitiveCompare(y) == .orderedAscending
            }
        }
        return keys.map { k in
            ProjectGroup(clientName: k, projects: byClient[k]!.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending })
        }
    }

    static func clientName(_ p: TTProject, _ names: [Int: String]) -> String? {
        if let n = p.clientName, !n.isEmpty { return n }
        if let id = p.clientId { return names[id] }
        return nil
    }
}
