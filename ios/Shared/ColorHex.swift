import SwiftUI

extension Color {
    /// `#RRGGBB` / `RRGGBB`; falls back to `fallback` for nil or malformed values.
    init(hex: String?, fallback: Color = .gray) {
        guard var s = hex?.trimmingCharacters(in: .whitespaces), !s.isEmpty else { self = fallback; return }
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.count == 6, let v = UInt32(s, radix: 16) else { self = fallback; return }
        self = Color(red: Double((v >> 16) & 0xFF) / 255, green: Double((v >> 8) & 0xFF) / 255, blue: Double(v & 0xFF) / 255)
    }
}

extension Color {
    static let brand = Color(red: 0.10, green: 0.62, blue: 0.62)
}
