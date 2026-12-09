import CryptoKit
import Foundation
import Security
import TimeTrackerCore

struct DesktopSignIn {
    /// Organization settings baked into the app's Info.plist at build time (see scripts/build.sh).
    static var api: URL? { configuredURL("TTAPIBaseURL") }
    private static var web: URL? {
        guard let base = configuredURL("TTWebBaseURL") else { return nil }
        return URL(string: base.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/app/desktop-sign-in")
    }
    /// Desktop sign-in needs both the API and the web app URLs; without them only manual connect is offered.
    static var isAvailable: Bool { api != nil && web != nil }
    static var organizationName: String? {
        let name = (Bundle.main.infoDictionary?["TTOrganizationName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return name?.isEmpty == false ? name : nil
    }

    private static func configuredURL(_ key: String) -> URL? {
        guard let text = (Bundle.main.infoDictionary?[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !text.isEmpty, let url = URL(string: text), ["http", "https"].contains(url.scheme ?? ""), url.host != nil else { return nil }
        return url
    }

    private let verifier: String
    let challenge: String
    private let expiration = Date().addingTimeInterval(600)

    init() throws {
        guard Self.isAvailable else { throw APIError.network("Sign-in is not configured for this build") }
        var random = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, random.count, &random) == errSecSuccess else {
            throw APIError.network("Could not start sign-in")
        }
        verifier = Self.base64url(Data(random))
        challenge = Self.base64url(Data(SHA256.hash(data: Data(verifier.utf8))))
    }

    var browserURL: URL {
        var url = URLComponents(url: Self.web!, resolvingAgainstBaseURL: false)!
        url.queryItems = [URLQueryItem(name: "platform", value: "mac"),
                          URLQueryItem(name: "challenge", value: challenge)]
        return url.url!
    }

    func code(from url: URL) -> String? {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              parts.scheme == "timetracker", parts.host == "work-sign-in",
              parts.user == nil, parts.password == nil, parts.port == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/", let fields = parts.queryItems, fields.count == 2,
              fields.first(where: { $0.name == "challenge" })?.value == challenge,
              let code = fields.first(where: { $0.name == "code" })?.value,
              code.range(of: #"^[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil else { return nil }
        return code
    }

    func exchange(code: String) async throws -> String {
        let error = APIError.network("Start sign-in again from the Time Tracker app.")
        guard expiration > Date() else { throw error }
        guard let api = Self.api else { throw error }
        let endpoint = api.appending(path: "tt/v1/desktop/exchange")
        var request = URLRequest(url: endpoint, timeoutInterval: 15)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["code": code, "verifier": verifier])
        let session = URLSession(configuration: .ephemeral, delegate: RefuseRedirects(), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              let token = try JSONDecoder().decode([String: String].self, from: data)["api_token"] else { throw error }
        return token
    }

    private static func base64url(_ value: Data) -> String {
        value.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}

private final class RefuseRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
