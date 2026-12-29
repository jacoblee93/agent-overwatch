import CryptoKit
import Foundation
import Security

/// Client side of the bridge's pairing protocol (bridge/src/pairing.ts).
///
/// The 12-digit code never leaves the watch. Both sides prove they know it with
/// HMACs that include the fingerprint of the TLS certificate the watch actually
/// saw, so a man-in-the-middle presenting its own certificate makes pairing fail.
enum Pairing {
    struct Result {
        let token: String
        let deviceId: String
        let hostName: String
        let caCertificate: Data
        let apiURL: URL
    }

    enum PairingError: LocalizedError {
        case badCode
        case unreachable(String)
        case rejected(String)
        case tampered(String)

        var errorDescription: String? {
            switch self {
            case .badCode: "The pairing code must be 12 digits."
            case let .unreachable(m): "Couldn't reach the pairing URL: \(m)"
            case let .rejected(m): m
            case let .tampered(m): "Pairing aborted — the connection may not be secure (\(m))."
            }
        }
    }

    private static let protocolID = "ow-pair-v1"

    private struct Response: Decodable {
        let deviceId: String
        let hostName: String
        let token: String
        let clientCert: String
        let caCert: String
        let url: String?
        let mac: String
    }

    private struct ErrorBody: Decodable { let error: String }

    /// How long to wait for the code to be typed on the host.
    static let waitLimit: TimeInterval = 5 * 60

    /// Tries at reaching the pairing address (1 + 2 + 4 + 8 s apart, plus the timeouts).
    private static let healthAttempts = 5

    /// Errors worth asking again for: the watch's network was asleep, or the connection dropped.
    private static func isNetworkError(_ error: Error) -> Bool {
        guard let e = error as? URLError else { return false }
        return [.notConnectedToInternet, .networkConnectionLost, .timedOut, .cannotConnectToHost, .cannotFindHost,
                .dnsLookupFailed, .secureConnectionFailed, .dataNotAllowed].contains(e.code)
    }

    /// A fresh 12-digit code for the watch to show (typed into `overwatch pair` on the host).
    static func makeCode() -> String {
        var rng = SystemRandomNumberGenerator() // cryptographically secure on Apple platforms
        return String((0 ..< 12).map { _ in Character(String(Int.random(in: 0 ... 9, using: &rng))) })
    }

    /// "1234 5678 9012"
    static func formatted(_ code: String) -> String {
        stride(from: 0, to: code.count, by: 4).map { i in
            let start = code.index(code.startIndex, offsetBy: i)
            return String(code[start ..< code.index(start, offsetBy: min(4, code.count - i))])
        }.joined(separator: " ")
    }

    /// What the user typed → the pairing URL: "my-mac.tailnet.ts.net" becomes
    /// https://my-mac.tailnet.ts.net:8443 (the Funnel pairing port), "localhost" becomes https://localhost:7880.
    /// What the watch MACs with the code (must match the bridge's `watchMacMessage` in pairing.ts).
    static func watchMacMessage(fingerprint: String, publicKey: String, nonce: String, deviceName: String, replaces: String?) -> String {
        "\(protocolID)|w|\(fingerprint)|\(publicKey)|\(nonce)|\(deviceName)|\(replaces ?? "")"
    }

    /// What the bridge MACs back (must match `bridgeMacMessage` in pairing.ts).
    static func bridgeMacMessage(fingerprint: String, nonce: String, clientCert: Data, caCert: Data, token: String, deviceId: String) -> String {
        "\(protocolID)|s|\(fingerprint)|\(nonce)|\(sha256Hex(clientCert))|\(sha256Hex(caCert))|\(token)|\(deviceId)"
    }

    static func mac(_ message: String, code: String) -> Data {
        Data(HMAC<SHA256>.authenticationCode(for: Data(message.utf8), using: SymmetricKey(data: Data(code.utf8))))
    }

    static func pairingURL(from typed: String) -> URL? {
        var s = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty else { return nil }
        if !s.contains("://") { s = "https://" + s }
        guard var c = URLComponents(string: s), c.scheme == "https", let host = c.host, !host.isEmpty else { return nil }
        if c.port == nil { c.port = ["localhost", "127.0.0.1"].contains(host) ? 7880 : 8443 }
        c.path = ""
        c.query = nil
        return c.url
    }

    /// `replaces`: this watch's old device id on the bridge, when re-pairing it; the bridge revokes it.
    /// `scanned`: the code came from the host's QR code, so the host already knows it.
    static func pair(pairURL: URL, code rawCode: String, deviceName: String, hostID: UUID, replaces: String? = nil, scanned: Bool = false) async throws -> Result {
        let code = rawCode.filter(\.isNumber)
        guard code.count == 12 else { throw PairingError.badCode }
        let codeKey = SymmetricKey(data: Data(code.utf8))

        do {
            let key = try DeviceIdentity.makeKey(for: hostID)
            let publicKey = try DeviceIdentity.publicKeyX963(key).base64EncodedString()
            var nonceBytes = [UInt8](repeating: 0, count: 32)
            guard SecRandomCopyBytes(kSecRandomDefault, nonceBytes.count, &nonceBytes) == errSecSuccess else {
                throw PairingError.rejected("Couldn't generate randomness.")
            }
            let nonce = Data(nonceBytes).base64EncodedString()

            let tls = PairingTLSDelegate()
            let config = URLSessionConfiguration.ephemeral
            config.timeoutIntervalForRequest = 20
            let session = URLSession(configuration: config, delegate: tls, delegateQueue: nil)
            defer { session.finishTasksAndInvalidate() }

            // 1. Learn the certificate this connection presents. A watch that just woke up often
            //    reports itself offline for a few seconds, so network errors get a few tries.
            var delay: TimeInterval = 1
            for attempt in 1 ... healthAttempts {
                do {
                    _ = try await session.data(from: pairURL.appending(path: "health"))
                    break
                } catch where isNetworkError(error) && attempt < healthAttempts {
                    try await Task.sleep(for: .seconds(delay))
                    delay = min(delay * 2, 8)
                } catch {
                    throw PairingError.unreachable("\(error.localizedDescription) Check the address, and run `overwatch doctor` on the host.")
                }
            }
            guard let fp = tls.fingerprints.first, tls.fingerprints.count == 1 else {
                throw PairingError.tampered("no certificate seen")
            }

            // 2. Prove we know the code, bound to that certificate.
            let watchMsg = watchMacMessage(fingerprint: fp, publicKey: publicKey, nonce: nonce, deviceName: deviceName, replaces: replaces)
            let mac = Data(HMAC<SHA256>.authenticationCode(for: Data(watchMsg.utf8), using: codeKey)).base64EncodedString()
            var req = URLRequest(url: pairURL.appending(path: "pair"))
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            var body = ["deviceName": deviceName, "publicKey": publicKey, "nonce": nonce, "mac": mac]
            if let replaces { body["replaces"] = replaces }
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
            // You type the code into `overwatch pair` on the host while this waits. Until then the
            // bridge answers 202. 401/410 mean the code typed there didn't match (or it locked after
            // too many tries); you can run `overwatch pair` again, so keep waiting.
            let deadline = Date().addingTimeInterval(waitLimit)
            var data = Data()
            var status = 0
            while true {
                try Task.checkCancellation()
                do {
                    let (d, response) = try await session.data(for: req)
                    data = d
                    status = (response as? HTTPURLResponse)?.statusCode ?? 0
                } catch where isNetworkError(error) && Date() < deadline {
                    // Asking again is safe: the bridge only uses up the code when it answers 200.
                    status = 0
                }
                guard [0, 202, 401, 410].contains(status) else { break }
                // A scanned code can't become right by waiting: it was used, ran out or was replaced.
                if scanned, status != 0 {
                    throw PairingError.rejected("This code was already used or has run out.")
                }
                guard Date() < deadline else {
                    throw PairingError.rejected("Timed out waiting for the code on the host. Tap Pair to try again.")
                }
                try await Task.sleep(for: .seconds(2))
            }
            guard status == 200 else {
                let message = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error ?? "HTTP \(status)"
                throw PairingError.rejected(message)
            }
            // Every connection in this exchange must have shown the same certificate.
            guard tls.fingerprints == [fp] else { throw PairingError.tampered("certificate changed mid-pairing") }

            // 3. Check the bridge's proof before trusting anything it sent.
            let r = try JSONDecoder().decode(Response.self, from: data)
            guard let clientDER = Data(base64Encoded: r.clientCert),
                  let caDER = Data(base64Encoded: r.caCert),
                  let bridgeMac = Data(base64Encoded: r.mac) else { throw PairingError.tampered("malformed response") }
            let bridgeMsg = bridgeMacMessage(fingerprint: fp, nonce: nonce, clientCert: clientDER, caCert: caDER, token: r.token, deviceId: r.deviceId)
            guard HMAC<SHA256>.isValidAuthenticationCode(bridgeMac, authenticating: Data(bridgeMsg.utf8), using: codeKey) else {
                throw PairingError.tampered("bridge proof didn't match")
            }

            // 4. The server certificate we saw must chain to the CA we were given,
            //    and the client certificate must be for our key.
            guard let ca = SecCertificateCreateWithData(nil, caDER as CFData),
                  let client = SecCertificateCreateWithData(nil, clientDER as CFData),
                  let leaf = tls.leaf(for: fp) else { throw PairingError.tampered("unreadable certificates") }
            var trust: SecTrust?
            SecTrustCreateWithCertificates(leaf, SecPolicyCreateBasicX509(), &trust)
            guard let trust, evaluate(trust, pinnedTo: ca) else { throw PairingError.tampered("server certificate isn't from this bridge's CA") }
            guard let certKey = SecCertificateCopyKey(client),
                  let certKeyData = SecKeyCopyExternalRepresentation(certKey, nil) as Data?,
                  certKeyData.base64EncodedString() == publicKey else { throw PairingError.tampered("client certificate isn't for this watch's key") }

            try DeviceIdentity.storeCertificate(client, for: hostID)
            guard DeviceIdentity.identity(for: hostID) != nil else { throw PairingError.rejected("Couldn't set up the client identity in the Keychain.") }

            return Result(
                token: r.token,
                deviceId: r.deviceId,
                hostName: r.hostName,
                caCertificate: caDER,
                apiURL: apiURL(from: pairURL, advertised: r.url)
            )
        } catch {
            DeviceIdentity.delete(for: hostID)
            throw error
        }
    }

    /// Where the mTLS API lives: the bridge's advertised `secure.publicURL` if set;
    /// otherwise the pairing host on 443 when pairing went through :8443 (the
    /// Funnel layout), or the port just below the pairing port (7880 → 7879).
    static func apiURL(from pairURL: URL, advertised: String?) -> URL {
        if let advertised, let url = URL(string: advertised), url.scheme == "https" { return url }
        var c = URLComponents(url: pairURL, resolvingAgainstBaseURL: false) ?? URLComponents()
        c.path = ""
        let port = pairURL.port ?? 443
        c.port = port == 8443 ? nil : port - 1
        return c.url ?? pairURL
    }

    /// A device name the bridge accepts: letters, digits, spaces and ' ’ . _ - (≤ 64).
    static func sanitizedDeviceName(_ raw: String) -> String {
        let allowed = raw.unicodeScalars.filter {
            CharacterSet.alphanumerics.contains($0) || " '’._-".unicodeScalars.contains($0)
        }
        let name = String(String.UnicodeScalarView(allowed)).trimmingCharacters(in: .whitespaces)
        return name.isEmpty ? "Apple Watch" : String(name.prefix(64))
    }
}
