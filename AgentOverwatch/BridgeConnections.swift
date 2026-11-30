import Foundation
import Security

/// The URL sessions the watch talks to each host on: one pinned, client-certificate
/// session per paired host (reused for keep-alive), or the plain one for token hosts.
@MainActor
final class BridgeConnections {
    private var sessions: [UUID: URLSession] = [:]
    private var delegates: [UUID: PinnedTLSDelegate] = [:]

    /// Why this host's pinned session last refused a TLS handshake, if it did.
    func rejection(for hostID: UUID) -> TLSRejection? {
        delegates[hostID]?.rejection
    }

    func client(for host: Host) -> BridgeClient? {
        guard let token = HostStore.token(for: host.id) else { return nil }
        switch host.auth {
        case .token:
            return BridgeClient(baseURL: host.baseURL, token: token, session: BridgeClient.plainSession)
        case .mtls:
            guard let session = mtlsSession(for: host) else { return nil }
            return BridgeClient(baseURL: host.baseURL, token: token, session: session)
        }
    }

    /// A timeout or dropped connection can mean the pooled connection to the bridge has gone
    /// dead mid-path (e.g. the watch switched between Wi-Fi and its iPhone): requests sent on it
    /// vanish, and URLSession keeps reusing it. Start over with a fresh session, so the next
    /// request opens a new connection. Requests already in flight finish on the old one.
    func dropIfDead(_ error: Error, hostID: UUID) {
        guard let e = error as? URLError,
              [.timedOut, .networkConnectionLost, .cannotConnectToHost, .secureConnectionFailed, .notConnectedToInternet].contains(e.code),
              let old = sessions.removeValue(forKey: hostID) else { return }
        old.finishTasksAndInvalidate()
        delegates[hostID] = nil
    }

    /// Forget a host's session (it was removed or re-paired), cancelling what's in flight.
    func close(_ hostID: UUID) {
        sessions.removeValue(forKey: hostID)?.invalidateAndCancel()
        delegates[hostID] = nil
    }

    private func mtlsSession(for host: Host) -> URLSession? {
        if let s = sessions[host.id] { return s }
        guard let der = host.caCertificate, let ca = SecCertificateCreateWithData(nil, der as CFData) else { return nil }
        let id = host.id
        let delegate = PinnedTLSDelegate(ca: ca) { DeviceIdentity.identity(for: id) }
        let session = URLSession(configuration: BridgeClient.configuration(), delegate: delegate, delegateQueue: nil)
        sessions[host.id] = session
        delegates[host.id] = delegate
        return session
    }
}
