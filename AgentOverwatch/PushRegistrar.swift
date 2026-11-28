import Foundation
import OSLog

/// Apple push: this watch's APNs token, and which hosts send it notifications
/// (those don't need local ones from background refresh).
@MainActor
final class PushRegistrar {
    private(set) var token: String? = UserDefaults.standard.string(forKey: "apnsToken")
    private var pushingHosts = Set<UUID>()
    private let log = Logger(subsystem: "dev.agentoverwatch", category: "push")

    #if DEBUG
    private let environment = "development"
    #else
    private let environment = "production"
    #endif

    /// watchOS handed us a token (it can change, e.g. after a restore).
    func setToken(_ deviceToken: Data) {
        let token = deviceToken.map { String(format: "%02x", $0) }.joined()
        self.token = token
        UserDefaults.standard.set(token, forKey: "apnsToken")
    }

    func pushes(_ hostID: UUID) -> Bool { pushingHosts.contains(hostID) }

    /// Register this watch with a host. A host without its own APNs key pushes through the
    /// relay: the token is registered there for the host's relay ID, and the host gets a handle
    /// (not the token's power to push).
    func register(with host: Host, client: BridgeClient, relay: RelayInfo?) async {
        guard let token else { return }
        do {
            var relayHandle: String?
            if let relay {
                relayHandle = try await Relay.handle(for: relay, token: token, environment: environment)
            }
            let r = try await client.registerPush(token: token, environment: environment, hostID: host.id, relayHandle: relayHandle)
            if r.pushEnabled { pushingHosts.insert(host.id) } else { pushingHosts.remove(host.id) }
        } catch {
            // Unreachable for now: background refresh posts local notifications for this host meanwhile.
            log.notice("Couldn't register for push with \(host.name, privacy: .public): \(error, privacy: .public)")
            pushingHosts.remove(host.id)
        }
    }

    func forget(_ hostID: UUID) {
        pushingHosts.remove(hostID)
    }
}
