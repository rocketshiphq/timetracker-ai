import ActivityKit
import Foundation

struct TimerActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        var description: String
        var projectName: String?
        var projectColor: String?
        var start: Date
    }
    var entryId: Int
}
