import Foundation
import OSLog
import Security

let storageLog = Logger(subsystem: "dev.agentoverwatch", category: "storage")

/// Hosts live in UserDefaults; their bearer tokens live in the Keychain.
enum HostStore {
    private static let hostsKey = "hosts.v1"
    private static let unreadableKey = "hosts.v1.unreadable"
    private static let service = "dev.agentoverwatch.bridge-token"

    static func loadHosts() -> [Host] {
        guard let data = UserDefaults.standard.data(forKey: hostsKey) else { return [] }
        do {
            return try JSONDecoder().decode([Host].self, from: data)
        } catch {
            // Every paired host would vanish, and the next save would overwrite them for good:
            // keep the unreadable copy aside (a later build can recover it) and say so in the logs.
            storageLog.error("Couldn't read the saved hosts (kept as \(unreadableKey, privacy: .public)): \(error, privacy: .public)")
            UserDefaults.standard.set(data, forKey: unreadableKey)
            return []
        }
    }

    static func saveHosts(_ hosts: [Host]) {
        do {
            UserDefaults.standard.set(try JSONEncoder().encode(hosts), forKey: hostsKey)
        } catch {
            storageLog.error("Couldn't save the hosts: \(error, privacy: .public)")
        }
    }

    // MARK: Last overview (so threads still show after a relaunch while the host is unreachable)

    private struct SavedOverview: Codable {
        let overview: Overview
        let at: Date
    }

    private static func overviewURL(for id: UUID) -> URL? {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?
            .appending(path: "overview-\(id.uuidString).json")
    }

    static func saveOverview(_ overview: Overview, at date: Date, for id: UUID) {
        guard let url = overviewURL(for: id) else { return }
        do {
            let data = try JSONEncoder().encode(SavedOverview(overview: overview, at: date))
            try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            storageLog.error("Couldn't cache a host's overview: \(error, privacy: .public)")
        }
    }

    /// The cached copy, or nil (none yet, or from an older app version: it's only a cache).
    static func loadOverview(for id: UUID) -> (overview: Overview, at: Date)? {
        guard let url = overviewURL(for: id), FileManager.default.fileExists(atPath: url.path()) else { return nil }
        do {
            let saved = try JSONDecoder().decode(SavedOverview.self, from: Data(contentsOf: url))
            return (saved.overview, saved.at)
        } catch {
            storageLog.notice("Ignoring a cached overview that doesn't decode: \(error, privacy: .public)")
            return nil
        }
    }

    static func deleteOverview(for id: UUID) {
        if let url = overviewURL(for: id) { try? FileManager.default.removeItem(at: url) }
    }

    static func token(for id: UUID) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: id.uuidString,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var out: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess,
              let data = out as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    @discardableResult
    static func setToken(_ token: String, for id: UUID) -> Bool {
        deleteToken(for: id)
        let attrs: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: id.uuidString,
            kSecValueData as String: Data(token.utf8),
            // Readable during background refresh, never synced off this device.
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        return SecItemAdd(attrs as CFDictionary, nil) == errSecSuccess
    }

    static func deleteToken(for id: UUID) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: id.uuidString,
        ]
        SecItemDelete(query as CFDictionary)
    }
}
