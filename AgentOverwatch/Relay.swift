import CryptoKit
import DeviceCheck
import Foundation

/// The Agent Overwatch relay: Apple push for hosts without an APNs key of their own.
/// The watch only ever registers with this build's own relay (OVERWATCH_RELAY_URL in
/// Config/Base.xcconfig), whatever a host suggests.
///
/// Registrations prove they come from the genuine app with App Attest: the watch attests a
/// Secure Enclave key with the relay once, then signs each registration with it.
enum Relay {
    static let url: URL? = (Bundle.main.object(forInfoDictionaryKey: "OverwatchRelayURL") as? String)
        .flatMap { $0.isEmpty ? nil : URL(string: $0) }

    enum RelayError: LocalizedError {
        case notConfigured, unexpectedRelay, attestUnsupported, failed(Int)
        var errorDescription: String? {
            switch self {
            case .notConfigured: "This build has no push relay."
            case .unexpectedRelay: "This host uses a different relay."
            case .attestUnsupported: "This device can't prove it runs the genuine app (App Attest), so the relay won't take it."
            case let .failed(code): "The relay said \(code)."
            }
        }
    }

    private struct HandleResponse: Decodable { let handle: String }

    /// A handle for this watch's push token, for one host (the relay returns the same one for a token it knows).
    static func handle(for info: RelayInfo, token: String, environment: String) async throws -> String {
        guard let url else { throw RelayError.notConfigured }
        guard URL(string: info.url)?.host() == url.host() else { throw RelayError.unexpectedRelay }
        guard DCAppAttestService.shared.isSupported else { throw RelayError.attestUnsupported }
        // Twice at most: once more with a fresh key if the relay doesn't know ours, or the device lost it.
        for attempt in 0..<2 {
            let keyID = try await attestor.keyID(relay: url)
            let body = try JSONSerialization.data(withJSONObject: [
                "bridgeId": info.bridgeId, "token": token, "environment": environment, "keyId": keyID,
            ])
            let assertion: Data
            do {
                assertion = try await DCAppAttestService.shared.generateAssertion(keyID, clientDataHash: Data(SHA256.hash(data: body)))
            } catch let error as DCError where error.code == .invalidKey && attempt == 0 {
                await attestor.forget(keyID)
                continue
            }
            var req = URLRequest(url: url.appending(path: "v1/push/handles"), timeoutInterval: 15)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue(assertion.base64EncodedString(), forHTTPHeaderField: "x-ow-assertion")
            req.httpBody = body
            let (data, response) = try await URLSession.shared.data(for: req)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if status == 401, attempt == 0, (try? JSONDecoder().decode(ErrorReason.self, from: data))?.reason == "Unattested" {
                await attestor.forget(keyID)
                continue
            }
            guard status == 200 else { throw RelayError.failed(status) }
            return try JSONDecoder().decode(HandleResponse.self, from: data).handle
        }
        throw RelayError.failed(401)
    }

    private struct ErrorReason: Decodable { let reason: String? }

    private static let attestor = Attestor()

    /// This install's App Attest key, attested with the relay (once; again only if it's lost).
    private actor Attestor {
        private static let defaultsKey = "appAttestKeyID"
        private var pending: Task<String, Error>?

        func keyID(relay: URL) async throws -> String {
            if let saved = UserDefaults.standard.string(forKey: Self.defaultsKey) { return saved }
            if let pending { return try await pending.value }
            let task = Task { try await Self.attestNewKey(relay: relay) }
            pending = task
            defer { pending = nil }
            let keyID = try await task.value
            UserDefaults.standard.set(keyID, forKey: Self.defaultsKey)
            return keyID
        }

        func forget(_ keyID: String) {
            if UserDefaults.standard.string(forKey: Self.defaultsKey) == keyID {
                UserDefaults.standard.removeObject(forKey: Self.defaultsKey)
            }
        }

        private struct Challenge: Decodable { let challenge: String }

        private static func attestNewKey(relay: URL) async throws -> String {
            let service = DCAppAttestService.shared
            let keyID = try await service.generateKey()
            let (challengeData, challengeResponse) = try await URLSession.shared.data(
                for: URLRequest(url: relay.appending(path: "v1/attest/challenge"), timeoutInterval: 15))
            let challengeStatus = (challengeResponse as? HTTPURLResponse)?.statusCode ?? 0
            guard challengeStatus == 200 else { throw RelayError.failed(challengeStatus) }
            let challenge = try JSONDecoder().decode(Challenge.self, from: challengeData).challenge
            // Apple signs over this hash; the relay checks it against the challenge it issued.
            let attestation = try await service.attestKey(keyID, clientDataHash: Data(SHA256.hash(data: Data(challenge.utf8))))
            var req = URLRequest(url: relay.appending(path: "v1/attest"), timeoutInterval: 15)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: [
                "keyId": keyID, "challenge": challenge, "attestation": attestation.base64EncodedString(),
            ])
            let (_, response) = try await URLSession.shared.data(for: req)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200 else { throw RelayError.failed(status) }
            return keyID
        }
    }
}
