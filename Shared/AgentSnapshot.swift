import Foundation

/// What the watch-face complication shows: the active agents and their states.
/// The app writes it to the shared App Group whenever it refreshes; the widget
/// extension only reads it (it never talks to the bridge itself).
struct AgentSnapshot: Codable, Equatable {
    var agents: [AgentRing.Agent]
    var updatedAt: Date

    /// The App Group the app and the complication share (group.<bundle ID prefix>, from Config/Base.xcconfig).
    static let appGroup = Bundle.main.object(forInfoDictionaryKey: "OverwatchAppGroup") as? String ?? "group.com.example.agentoverwatch"
    static let widgetKind = "AgentRing"
    private static let key = "agentSnapshot"

    static func load() -> AgentSnapshot? {
        guard let data = UserDefaults(suiteName: appGroup)?.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(AgentSnapshot.self, from: data)
    }

    func save() {
        guard let data = try? JSONEncoder().encode(self) else { return }
        UserDefaults(suiteName: Self.appGroup)?.set(data, forKey: Self.key)
    }

    var waitingCount: Int { agents.filter { $0.state != .working }.count }

    /// "3 agents" / "All quiet"
    var headline: String { agents.isEmpty ? "All quiet" : "\(agents.count) agent\(agents.count == 1 ? "" : "s")" }

    /// "1 needs you" / "All working" / "No agents running"
    var detail: String {
        if agents.isEmpty { return "No agents running" }
        let n = waitingCount
        return n > 0 ? "\(n) need\(n == 1 ? "s" : "") you" : "All working"
    }
}
