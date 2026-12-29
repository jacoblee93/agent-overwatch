import Foundation

/// What `overwatch pair` puts in its QR code: agentoverwatch://pair?h=<address>&c=<12-digit code>&n=<host name>.
/// Compiled into both the iPhone app (which opens the link) and the watch app (which pairs with it).
struct PairingLink: Equatable {
    /// The bridge's pairing address, e.g. "my-mac.tailnet.ts.net" (port 8443 implied) or "localhost".
    let host: String
    let code: String
    let name: String

    init?(url: URL) {
        guard url.scheme == "agentoverwatch", url.host() == "pair",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return nil }
        let value = { (key: String) in items.first { $0.name == key }?.value ?? "" }
        self.init(host: value("h"), code: value("c"), name: value("n"))
    }

    init?(host: String, code: String, name: String) {
        // A host name with an optional port, nothing else (no scheme, path or credentials).
        guard host.range(of: #"^[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$"#, options: .regularExpression) != nil,
              code.range(of: #"^[0-9]{12}$"#, options: .regularExpression) != nil else { return nil }
        self.host = host
        self.code = code
        self.name = String(name.prefix(64))
    }

    /// Sent to the watch over WatchConnectivity.
    var message: [String: Any] {
        ["kind": "pair", "host": host, "code": code, "name": name, "sentAt": Date.now.timeIntervalSince1970]
    }

    init?(message: [String: Any]) {
        guard message["kind"] as? String == "pair",
              let host = message["host"] as? String, let code = message["code"] as? String else { return nil }
        // A code is only good for the bridge's pairing window (5 minutes).
        if let sentAt = message["sentAt"] as? Double, Date.now.timeIntervalSince1970 - sentAt > 5 * 60 { return nil }
        self.init(host: host, code: code, name: message["name"] as? String ?? "")
    }
}

/// How pairing is going, sent from the watch to the iPhone app that handed over the code.
struct PairingUpdate: Equatable {
    enum State: Equatable {
        case pairing, paired, failed(String)
    }

    /// The code this is about, so an update for an older one is ignored.
    let code: String
    let state: State

    init(code: String, state: State) {
        self.code = code
        self.state = state
    }

    var message: [String: Any] {
        var out: [String: Any] = ["kind": "pairing", "code": code]
        switch state {
        case .pairing: out["state"] = "pairing"
        case .paired: out["state"] = "paired"
        case let .failed(reason):
            out["state"] = "failed"
            out["reason"] = String(reason.prefix(300))
        }
        return out
    }

    init?(message: [String: Any]) {
        guard message["kind"] as? String == "pairing",
              let code = message["code"] as? String,
              code.range(of: #"^[0-9]{12}$"#, options: .regularExpression) != nil else { return nil }
        switch message["state"] as? String {
        case "pairing": state = .pairing
        case "paired": state = .paired
        case "failed": state = .failed(String((message["reason"] as? String ?? "").prefix(300)))
        default: return nil
        }
        self.code = code
    }
}

/// A Mac the watch is paired with, as the iPhone app shows it. The watch sends the list in its
/// WatchConnectivity application context whenever it changes. No credentials: names and status only.
struct PairedMac: Codable, Equatable, Identifiable {
    let id: String
    let name: String
    /// e.g. "my-mac.tailnet.ts.net"
    let address: String
    /// nil when the watch reached it last time; otherwise what's wrong, e.g. "Can't reach the host".
    let problem: String?
    /// When the watch last heard from it.
    let lastSeen: Date?
    let working: Int
    let waiting: Int

    static let contextKey = "pairedMacs"

    static func context(_ macs: [PairedMac]) -> [String: Any] {
        [contextKey: (try? JSONEncoder().encode(macs)) ?? Data(), AppVersion.contextKey: AppVersion.current]
    }

    static func from(context: [String: Any]) -> [PairedMac]? {
        guard let data = context[contextKey] as? Data else { return nil }
        return try? JSONDecoder().decode([PairedMac].self, from: data)
    }
}
