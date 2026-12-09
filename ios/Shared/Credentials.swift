import Foundation
import Security

/// Server URL + API token. The token lives in the Keychain (shared with the widget extension through the
/// app's keychain access group); the server URL is not secret and sits in the App Group defaults.
struct Credentials: Equatable {
    var baseURL: URL
    var token: String
}

protocol CredentialStore: AnyObject {
    func load() -> Credentials?
    @discardableResult func save(_ c: Credentials) -> Bool
    func clear()
}

final class KeychainCredentialStore: CredentialStore {
    private let account = "api-token"
    private let urlKey = "serverURL"
    private let defaults: UserDefaults

    init(defaults: UserDefaults = AppGroup.defaults) { self.defaults = defaults }

    private var baseQuery: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: AppGroup.keychainService,
         kSecAttrAccount as String: account]
    }

    func load() -> Credentials? {
        guard let s = defaults.string(forKey: urlKey), let url = URL(string: s) else { return nil }
        var q = baseQuery
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data,
              let token = String(data: data, encoding: .utf8), !token.isEmpty else { return nil }
        return Credentials(baseURL: url, token: token)
    }

    @discardableResult
    func save(_ c: Credentials) -> Bool {
        SecItemDelete(baseQuery as CFDictionary)
        var q = baseQuery
        q[kSecValueData as String] = Data(c.token.utf8)
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        let ok = SecItemAdd(q as CFDictionary, nil) == errSecSuccess
        if ok { defaults.set(c.baseURL.absoluteString, forKey: urlKey) }
        return ok
    }

    func clear() {
        SecItemDelete(baseQuery as CFDictionary)
        defaults.removeObject(forKey: urlKey)
    }
}

final class InMemoryCredentialStore: CredentialStore {
    var value: Credentials?
    init(_ value: Credentials? = nil) { self.value = value }
    func load() -> Credentials? { value }
    func save(_ c: Credentials) -> Bool { value = c; return true }
    func clear() { value = nil }
}
