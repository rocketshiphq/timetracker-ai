import Foundation
import Network

/// NWPathMonitor wrapper: calls `onChange(isReachable)` on the main queue.
final class Reachability {
    private let monitor = NWPathMonitor()
    private(set) var isReachable = true
    var onChange: ((Bool) -> Void)?

    func start() {
        monitor.pathUpdateHandler = { [weak self] path in
            let ok = path.status == .satisfied
            DispatchQueue.main.async {
                guard let self else { return }
                let changed = ok != self.isReachable
                self.isReachable = ok
                if changed { self.onChange?(ok) }
            }
        }
        monitor.start(queue: DispatchQueue(label: (Bundle.main.bundleIdentifier ?? "com.example.timetracker") + ".reachability"))
    }
}
