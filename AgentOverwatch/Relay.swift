import Foundation

/// The Agent Overwatch relay: Apple push for hosts without an APNs key of their own.
/// The watch only ever registers with this build's own relay (OVERWATCH_RELAY_URL in
/// Config/Base.xcconfig), whatever a host suggests.
enum Relay {
    static let url: URL? = (Bundle.main.object(forInfoDictionaryKey: "OverwatchRelayURL") as? String)
        .flatMap { $0.isEmpty ? nil : URL(string: $0) }

    enum RelayError: LocalizedError {
        case notConfigured, unexpectedRelay, failed(Int)
        var errorDescription: String? {
            switch self {
            case .notConfigured: "This build has no push relay."
            case .unexpectedRelay: "This host uses a different relay."
            case let .failed(code): "The relay said \(code)."
            }
        }
    }

    private struct HandleResponse: Decodable { let handle: String }

    /// A handle for this watch's push token, for one host (the relay returns the same one for a token it knows).
    static func handle(for info: RelayInfo, token: String, environment: String) async throws -> String {
        guard let url else { throw RelayError.notConfigured }
        guard URL(string: info.url)?.host() == url.host() else { throw RelayError.unexpectedRelay }
        var req = URLRequest(url: url.appending(path: "v1/push/handles"), timeoutInterval: 15)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: ["bridgeId": info.bridgeId, "token": token, "environment": environment])
        let (data, response) = try await URLSession.shared.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else { throw RelayError.failed(status) }
        return try JSONDecoder().decode(HandleResponse.self, from: data).handle
    }
}
