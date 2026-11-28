import AppIntents
import Foundation

/// "Ask Overwatch" (Siri, Shortcuts, the Action button on Ultra): start a thread
/// with whatever New thread last used — host, agent, directory, model, effort, mode.
struct AskOverwatchIntent: AppIntent {
    static let title: LocalizedStringResource = "Ask Overwatch"
    static let description = IntentDescription("Start a new agent thread with your default agent and directory.")

    @Parameter(title: "Prompt", requestValueDialog: "What should it do?")
    var prompt: String

    static var parameterSummary: some ParameterSummary {
        Summary("Ask Overwatch to \(\.$prompt)")
    }

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog {
        let started = try await AppModel.shared.startThreadWithDefaults(prompt: prompt)
        return .result(dialog: "Started \(started.agentName) in \(started.directoryName).")
    }
}

struct OverwatchShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: AskOverwatchIntent(),
            phrases: [
                "Ask \(.applicationName)",
                "Start a thread in \(.applicationName)",
                "New \(.applicationName) thread",
            ],
            shortTitle: "Ask Overwatch",
            systemImageName: "plus.bubble"
        )
    }
}

enum AskOverwatchError: LocalizedError {
    case noHost
    case noAgent
    case noDirectory

    var errorDescription: String? {
        switch self {
        case .noHost: "Add a host in Agent Overwatch first."
        case .noAgent: "That host has no agents set up."
        case .noDirectory: "That host has no directories. Run `overwatch dirs add` on your Mac."
        }
    }
}
