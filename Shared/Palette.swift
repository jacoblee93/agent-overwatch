import SwiftUI

/// The "Beacon" palette: one warm light on true black.
///
/// - beacon: the brand, and anything that needs you (approvals, your turn)
/// - signal: agents at work, the agent ring
/// - ok / halt: allow / deny, success / failure
/// - ink: primary marks on black (dots, the "you" in the ring)
///
/// The app's AccentColor asset is `beacon`.
enum Theme {
    static let beacon = Color(hex: 0xFFB23F)
    static let signal = Color(hex: 0x5CD6E0)
    static let ok = Color(hex: 0x3DDC97)
    static let halt = Color(hex: 0xFF5F57)
    static let ink = Color(hex: 0xE8EAED)
    static let panel = Color(hex: 0x16191E)
    /// Text and icons on a beacon fill.
    static let onBeacon = Color(hex: 0x2A1A00)
}

extension Color {
    init(hex: UInt32) {
        self.init(
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255
        )
    }
}
