import Foundation

/// "1.0.2 (202612281718)": the version and build of this app, on the iPhone or the watch.
enum AppVersion {
    static let contextKey = "watchVersion"

    static let current: String = {
        let info = Bundle.main.infoDictionary
        let version = info?["CFBundleShortVersionString"] as? String ?? "?"
        let build = info?["CFBundleVersion"] as? String ?? "?"
        return "\(version) (\(build))"
    }()

    /// The watch app's version, from the context it sends the iPhone.
    static func watch(from context: [String: Any]) -> String? {
        (context[contextKey] as? String).map { String($0.prefix(40)) }
    }
}
