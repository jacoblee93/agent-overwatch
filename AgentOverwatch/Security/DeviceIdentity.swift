import Foundation
import Security

/// The watch's per-host TLS client identity: a P-256 private key created on the
/// watch (in the Secure Enclave when available) plus the certificate the bridge
/// issued for it at pairing. Only the public key ever leaves the device.
enum DeviceIdentity {
    enum IdentityError: LocalizedError {
        case keyCreation(String)
        case publicKeyExport
        case badCertificate
        case keychain(OSStatus)

        var errorDescription: String? {
            switch self {
            case let .keyCreation(m): "Couldn't create a key: \(m)"
            case .publicKeyExport: "Couldn't export the public key."
            case .badCertificate: "The bridge sent an invalid certificate."
            case let .keychain(s): "Keychain error \(s)."
            }
        }
    }

    private static func keyTag(_ id: UUID) -> Data { Data("dev.agentoverwatch.key.\(id.uuidString)".utf8) }
    private static func certLabel(_ id: UUID) -> String { "dev.agentoverwatch.cert.\(id.uuidString)" }

    /// Creates (replacing any previous) the private key for a host.
    static func makeKey(for id: UUID) throws -> SecKey {
        deleteKey(for: id)
        var error: Unmanaged<CFError>?
        #if !targetEnvironment(simulator)
        if let access = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, &error
        ) {
            let attrs: [String: Any] = [
                kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
                kSecAttrKeySizeInBits as String: 256,
                kSecAttrTokenID as String: kSecAttrTokenIDSecureEnclave,
                kSecPrivateKeyAttrs as String: [
                    kSecAttrIsPermanent as String: true,
                    kSecAttrApplicationTag as String: keyTag(id),
                    kSecAttrAccessControl as String: access,
                ],
            ]
            if let key = SecKeyCreateRandomKey(attrs as CFDictionary, &error) { return key }
        }
        #endif
        // Simulator, or no Secure Enclave: a regular Keychain key that never leaves this device.
        let attrs: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256,
            kSecPrivateKeyAttrs as String: [
                kSecAttrIsPermanent as String: true,
                kSecAttrApplicationTag as String: keyTag(id),
                kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            ],
        ]
        guard let key = SecKeyCreateRandomKey(attrs as CFDictionary, &error) else {
            throw IdentityError.keyCreation((error?.takeRetainedValue()).map { "\($0)" } ?? "unknown")
        }
        return key
    }

    /// The X9.63 uncompressed point (0x04 || X || Y) the bridge expects.
    static func publicKeyX963(_ privateKey: SecKey) throws -> Data {
        guard let pub = SecKeyCopyPublicKey(privateKey),
              let data = SecKeyCopyExternalRepresentation(pub, nil) as Data?,
              data.count == 65 else { throw IdentityError.publicKeyExport }
        return data
    }

    /// Stores the client certificate; the Keychain pairs it with the key into a SecIdentity.
    static func storeCertificate(_ certificate: SecCertificate, for id: UUID) throws {
        deleteCertificate(for: id)
        let status = SecItemAdd([
            kSecClass as String: kSecClassCertificate,
            kSecValueRef as String: certificate,
            kSecAttrLabel as String: certLabel(id),
        ] as CFDictionary, nil)
        guard status == errSecSuccess else { throw IdentityError.keychain(status) }
    }

    static func identity(for id: UUID) -> SecIdentity? {
        var out: CFTypeRef?
        let status = SecItemCopyMatching([
            kSecClass as String: kSecClassIdentity,
            kSecAttrLabel as String: certLabel(id),
            kSecReturnRef as String: true,
        ] as CFDictionary, &out)
        guard status == errSecSuccess, let out else { return nil }
        return (out as! SecIdentity)
    }

    static func delete(for id: UUID) {
        deleteKey(for: id)
        deleteCertificate(for: id)
    }

    private static func deleteKey(for id: UUID) {
        SecItemDelete([
            kSecClass as String: kSecClassKey,
            kSecAttrApplicationTag as String: keyTag(id),
        ] as CFDictionary)
    }

    private static func deleteCertificate(for id: UUID) {
        SecItemDelete([
            kSecClass as String: kSecClassCertificate,
            kSecAttrLabel as String: certLabel(id),
        ] as CFDictionary)
    }
}
