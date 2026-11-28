#if DEBUG && targetEnvironment(simulator)
import Foundation
import OSLog

/// Simulator-only shortcuts so you don't have to type on a tiny screen. Compiled out of Release and device builds.
extension AppModel {
    private var devLog: Logger { Logger(subsystem: "dev.agentoverwatch", category: "dev") }

    /// From the launch environment (`SIMCTL_CHILD_…` with `xcrun simctl launch`):
    /// - OVERWATCH_DEV_PAIR_LINK: what the iPhone app would hand over (agentoverwatch://pair?h=…&c=…&n=…)
    /// - OVERWATCH_DEV_PAIR_URL + OVERWATCH_DEV_PAIR_CODE: the real pairing protocol with a fixed code
    /// - OVERWATCH_DEV_URL + OVERWATCH_DEV_TOKEN: a token-only host
    func seedDevHostIfNeeded() {
        let env = ProcessInfo.processInfo.environment
        if let raw = env["OVERWATCH_DEV_PAIR_LINK"], let url = URL(string: raw), let link = PairingLink(url: url) {
            Task { @MainActor in await self.pairFromPhone(link) }
            return
        }
        if hosts.isEmpty, let raw = env["OVERWATCH_DEV_PAIR_URL"], let url = URL(string: raw),
           let code = env["OVERWATCH_DEV_PAIR_CODE"] {
            Task { @MainActor in
                do {
                    try await self.pairHost(name: env["OVERWATCH_DEV_NAME"] ?? "", pairURL: url, code: code)
                    devLog.info("DEVPAIR ok: \(self.hosts.first?.baseURL.absoluteString ?? "-", privacy: .public)")
                } catch {
                    devLog.error("DEVPAIR failed: \(error.localizedDescription, privacy: .public)")
                }
            }
            return
        }
        guard hosts.isEmpty,
              let raw = env["OVERWATCH_DEV_URL"], let url = URL(string: raw),
              let token = env["OVERWATCH_DEV_TOKEN"], !token.isEmpty else { return }
        let isLocal = ["localhost", "127.0.0.1"].contains(url.host() ?? "")
        guard url.scheme == "https" || (url.scheme == "http" && isLocal) else { return }
        let host = Host(id: UUID(), name: env["OVERWATCH_DEV_NAME"] ?? "Simulator host", baseURL: url)
        guard HostStore.setToken(token, for: host.id) else { return }
        hosts = [host]
        HostStore.saveHosts(hosts)
    }
}
#endif
