import Foundation
import XCTest
@testable import TimeTrackerCore

func fixture(_ name: String) throws -> Data {
    let url = Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures")
        ?? Bundle.module.url(forResource: name, withExtension: "json")
    return try Data(contentsOf: try XCTUnwrap(url, "missing fixture \(name)"))
}

func date(_ s: String) -> Date { TTDate.parse(s)! }

func gregorian(_ tz: String) -> Calendar {
    var c = Calendar(identifier: .gregorian); c.timeZone = TimeZone(identifier: tz)!; return c
}

func entry(id: Int = 1, start: String, stop: String? = nil, desc: String = "Work", project: Int? = 7) -> TTTimeEntry {
    TTTimeEntry(id: id, workspaceId: 100, projectId: project, billable: true, start: date(start), stop: stop.map(date), description: desc, tagIds: [3])
}

final class MockTransport: HTTPTransport, @unchecked Sendable {
    struct Call { let method: String; let path: String; let query: String?; let body: Data? }
    private let lock = NSLock()
    private var _calls: [Call] = []
    var handler: @Sendable (URLRequest) throws -> (Int, Data)
    init(handler: @escaping @Sendable (URLRequest) throws -> (Int, Data)) { self.handler = handler }
    var calls: [Call] { lock.lock(); defer { lock.unlock() }; return _calls }
    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        lock.lock(); _calls.append(Call(method: request.httpMethod ?? "", path: request.url?.path ?? "", query: request.url?.query, body: request.httpBody)); lock.unlock()
        let (status, data) = try handler(request)
        return (data, HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }
}
