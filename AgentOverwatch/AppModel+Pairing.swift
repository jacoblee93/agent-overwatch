import Foundation
import WatchKit

enum PhonePairing: Equatable {
    case pairing(String), paired(String), failed(String)
}

/// Adding, re-pairing and removing hosts.
extension AppModel {
    /// A pairing link the iPhone app handed over (from `overwatch pair`'s QR code).
    func pairFromPhone(_ link: PairingLink) async {
        // The same hand-off can arrive twice (message, then the queued copy).
        guard link.code != lastPhoneCode else { return }
        lastPhoneCode = link.code
        let label = link.name.isEmpty ? link.host : link.name
        guard let url = Pairing.pairingURL(from: link.host) else {
            phonePairing = .failed("\(link.host) can't be used for pairing.")
            return
        }
        phonePairing = .pairing(label)
        // Already paired with this Mac: pair it again in place (same name, new certificate).
        let existing = hosts.first { $0.baseURL.host() == url.host() }
        do {
            try await pairHost(name: existing?.name ?? link.name, pairURL: url, code: link.code, replacing: existing?.id)
            phonePairing = .paired(label)
            WKInterfaceDevice.current().play(.success)
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            if phonePairing == .paired(label) { phonePairing = nil }
        } catch {
            phonePairing = .failed(error.localizedDescription)
            WKInterfaceDevice.current().play(.failure)
        }
    }

    /// Pair with a bridge: the watch gets a client certificate and pins the bridge's CA.
    /// With `replacing`, re-pairs an existing host (same address and name) after its certificate
    /// stopped working: the bridge revokes the old device, and the old credentials here are only
    /// deleted once the new ones are saved.
    func pairHost(name: String, pairURL: URL, code: String, replacing oldID: UUID? = nil) async throws {
        let id = UUID()
        let deviceName = Pairing.sanitizedDeviceName(WKInterfaceDevice.current().name)
        let replaces = oldID.flatMap { host($0)?.deviceID }
        let result = try await Pairing.pair(pairURL: pairURL, code: code, deviceName: deviceName, hostID: id, replaces: replaces)
        var host = Host(
            id: id,
            name: name.isEmpty ? result.hostName : name,
            baseURL: result.apiURL,
            auth: .mtls,
            caCertificate: result.caCertificate,
            deviceID: result.deviceId
        )
        guard HostStore.setToken(result.token, for: id) else {
            DeviceIdentity.delete(for: id)
            throw BridgeError.notConfigured
        }
        if let oldID, let index = hosts.firstIndex(where: { $0.id == oldID }) {
            host.name = hosts[index].name
            forgetCredentials(oldID)
            hosts[index] = host
            HostStore.saveHosts(hosts)
            if isActive { startPolling(host) }
            Task { await registerPush(with: host) }
            publishAgentSnapshot()
        } else {
            add(host)
        }
    }

    /// Token-only host (localhost/simulator, or `tailscale serve` on your tailnet).
    func addTokenHost(name: String, url: URL, token: String) async throws {
        // Validate before saving.
        _ = try await BridgeClient(baseURL: url, token: token, session: BridgeClient.plainSession).overview()
        let host = Host(id: UUID(), name: name.isEmpty ? (url.host() ?? "Host") : name, baseURL: url)
        HostStore.setToken(token, for: host.id)
        add(host)
    }

    func removeHost(_ id: UUID) {
        forgetCredentials(id)
        HostStore.deleteOverview(for: id)
        hosts.removeAll { $0.id == id }
        HostStore.saveHosts(hosts)
        publishAgentSnapshot()
    }

    private func add(_ host: Host) {
        hosts.append(host)
        HostStore.saveHosts(hosts)
        if isActive { startPolling(host) }
        Task { await registerPush(with: host) }
    }

    /// Stop talking to a host and delete its token and client identity from the Keychain.
    private func forgetCredentials(_ id: UUID) {
        pollTasks.removeValue(forKey: id)?.cancel()
        HostStore.deleteToken(for: id)
        DeviceIdentity.delete(for: id)
        connections.close(id)
        push.forget(id)
        states[id] = nil
    }
}
