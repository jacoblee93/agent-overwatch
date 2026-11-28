import CryptoKit
import Foundation
import Security

func sha256Hex(_ data: Data) -> String {
    SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
}

/// Leaf certificate DER from a server trust.
func leafCertificate(_ trust: SecTrust) -> SecCertificate? {
    (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first
}

/// Checks that `trust` chains to `ca` and nothing else. Host names aren't
/// checked: the CA is private to one bridge and only ever signs that bridge's
/// server certificate, so it works behind any hostname (Funnel, ngrok, an IP…).
func evaluate(_ trust: SecTrust, pinnedTo ca: SecCertificate) -> Bool {
    SecTrustSetPolicies(trust, SecPolicyCreateBasicX509())
    SecTrustSetAnchorCertificates(trust, [ca] as CFArray)
    SecTrustSetAnchorCertificatesOnly(trust, true)
    return SecTrustEvaluateWithError(trust, nil)
}

/// Normal operation for a paired host: pin the bridge's CA and present our
/// client certificate when asked.
final class PinnedTLSDelegate: NSObject, URLSessionDelegate {
    private let ca: SecCertificate
    private let identity: () -> SecIdentity?

    init(ca: SecCertificate, identity: @escaping () -> SecIdentity?) {
        self.ca = ca
        self.identity = identity
    }

    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge
    ) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        switch challenge.protectionSpace.authenticationMethod {
        case NSURLAuthenticationMethodServerTrust:
            guard let trust = challenge.protectionSpace.serverTrust, evaluate(trust, pinnedTo: ca) else {
                return (.cancelAuthenticationChallenge, nil)
            }
            return (.useCredential, URLCredential(trust: trust))
        case NSURLAuthenticationMethodClientCertificate:
            guard let identity = identity() else { return (.cancelAuthenticationChallenge, nil) }
            return (.useCredential, URLCredential(identity: identity, certificates: nil, persistence: .forSession))
        default:
            return (.performDefaultHandling, nil)
        }
    }
}

/// Pairing only: we don't know the bridge's CA yet, so accept the server
/// certificate but record its fingerprint. Pairing.swift binds that fingerprint
/// into the HMACs, which is what actually authenticates the bridge.
final class PairingTLSDelegate: NSObject, URLSessionDelegate {
    private let lock = NSLock()
    private var seen: [String] = []
    private var leaves: [String: SecCertificate] = [:]

    var fingerprints: Set<String> { lock.withLock { Set(seen) } }
    func leaf(for fingerprint: String) -> SecCertificate? { lock.withLock { leaves[fingerprint] } }

    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge
    ) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust,
              let leaf = leafCertificate(trust) else {
            return (.performDefaultHandling, nil)
        }
        let fp = sha256Hex(SecCertificateCopyData(leaf) as Data)
        lock.withLock {
            seen.append(fp)
            leaves[fp] = leaf
        }
        return (.useCredential, URLCredential(trust: trust))
    }
}
