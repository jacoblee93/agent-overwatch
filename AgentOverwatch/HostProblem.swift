import Foundation

/// Why a host can't be used right now, and what to do about it.
enum HostProblem: Hashable {
    /// The bridge no longer recognizes this watch (revoked, or the bridge was reset).
    case revoked
    /// This watch can't read its saved pairing (e.g. the app was reinstalled or re-signed).
    case missingCredentials
    /// Token rejected (token mode, or a stale device token).
    case unauthorized
    /// The server didn't prove it's the bridge we paired with.
    case untrusted
    /// Network-level failure: bridge down, ingress off, or the watch is offline.
    case unreachable(offline: Bool)
    case other(String)

    /// `rejection` is why the host's pinned session last refused a handshake, which is the only
    /// way to tell a refused certificate from any other cancelled request. Returns nil for a plain
    /// cancellation (a view went away, the app was suspended, a background task ran out of time).
    static func classify(_ error: Error, auth: Host.Auth, rejection: TLSRejection? = nil) -> HostProblem? {
        if let e = error as? URLError, e.code == .cancelled {
            switch rejection {
            case .serverCertificate: return auth == .mtls ? .untrusted : nil
            case .missingIdentity: return .missingCredentials
            case nil: return nil
            }
        }
        if error is CancellationError { return nil }
        if let e = error as? BridgeError {
            switch e {
            case .revoked: return .revoked
            case .unauthorized, .notConfigured: return .unauthorized
            case let .http(code, message): return .other(message.isEmpty ? "HTTP \(code)" : message)
            }
        }
        if let e = error as? URLError {
            switch e.code {
            case .clientCertificateRejected, .clientCertificateRequired:
                return .revoked
            case .serverCertificateUntrusted, .serverCertificateHasUnknownRoot, .serverCertificateHasBadDate,
                 .serverCertificateNotYetValid:
                return auth == .mtls ? .untrusted : .other(e.localizedDescription)
            case .notConnectedToInternet, .dataNotAllowed, .internationalRoamingOff:
                return .unreachable(offline: true)
            case .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed, .timedOut, .networkConnectionLost,
                 .secureConnectionFailed, .badServerResponse:
                return .unreachable(offline: false)
            default:
                return .other(e.localizedDescription)
            }
        }
        return .other(error.localizedDescription)
    }

    var title: String {
        switch self {
        case .revoked: "This watch isn't paired anymore"
        case .missingCredentials: "Pairing data is missing"
        case .unauthorized: "Not authorized"
        case .untrusted: "Bridge identity changed"
        case .unreachable(true): "This watch is offline"
        case .unreachable(false): "Can't reach the bridge"
        case .other: "Something went wrong"
        }
    }

    var symbol: String {
        switch self {
        case .revoked, .unauthorized, .missingCredentials: "person.crop.circle.badge.xmark"
        case .untrusted: "exclamationmark.shield.fill"
        case .unreachable: "wifi.exclamationmark"
        case .other: "exclamationmark.triangle.fill"
        }
    }

    /// Whether the fix is to pair again (vs. waiting / fixing the host).
    var needsRepair: Bool {
        switch self {
        case .revoked, .unauthorized, .untrusted, .missingCredentials: true
        default: false
        }
    }

    /// Short, numbered instructions that fit on a watch.
    func fixSteps(hostName: String) -> [String] {
        let repair = [
            "On the host, run `overwatch pair` and scan the QR code with your iPhone.",
            "No iPhone app? Tap Pair again below, and type its code into `overwatch pair --type`.",
        ]
        switch self {
        case .revoked:
            return ["The watch was revoked, or the bridge was reset."] + repair
        case .missingCredentials:
            return ["This watch can't read its saved pairing (the app was reinstalled or re-signed)."] + repair
        case .unauthorized:
            return repair + ["Token host? Check it with `overwatch token`."]
        case .untrusted:
            return [
                "The bridge's certificates were reset, or something is intercepting the connection.",
                "Run `overwatch doctor` on the host.",
            ] + repair
        case .unreachable(true):
            return ["Connect the watch to Wi-Fi or cellular, or bring your iPhone nearby."]
        case .unreachable(false):
            return [
                "Make sure the bridge is running: `overwatch start`.",
                "Run `overwatch doctor` on the host. It checks the ports and your public URL.",
                "Away from home? Check your ingress (e.g. Tailscale Funnel) is on.",
            ]
        case let .other(message):
            return [message, "Run `overwatch doctor` on the host."]
        }
    }
}
