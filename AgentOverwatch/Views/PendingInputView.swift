import SwiftUI
import WatchKit

struct PendingInputView: View {
    let hostID: UUID
    let request: PendingInput

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 4) {
                    AgentIcon(kind: request.agentKind, name: request.agentName)
                    Text(request.threadTitle).font(.caption2).foregroundStyle(.secondary).lineLimit(2)
                }
                Text(request.title).font(.headline)

                // The decision comes first, so it's reachable without scrolling.
                if request.isQuestion {
                    QuestionForm(request: request, busy: busy) { answers in
                        Task { await submit(answers) }
                    }
                } else {
                    ApprovalButtons(request: request, busy: busy, onChoose: { option in
                        Task { await answer(option?.optionId) }
                    }, onRemember: { option in
                        Task { await answer(option.optionId, remember: true) }
                    })
                }

                if let error {
                    Text(error).font(.caption2).foregroundStyle(Theme.halt)
                }

                if let detail = request.detail, !detail.isEmpty {
                    Text(detail)
                        .font(.system(.caption2, design: .monospaced))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(.white.opacity(0.08), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                }

                NavigationLink(value: Route.thread(hostID: hostID, threadID: request.threadId)) {
                    Label("Open thread", systemImage: "text.bubble")
                }
                .buttonStyle(TileButtonStyle())
            }
        }
        .navigationTitle(request.isQuestion ? "Question" : "Approve?")
    }

    private func answer(_ optionID: String?, remember: Bool = false) async {
        await run { try await model.approve(hostID: hostID, inputID: request.id, optionID: optionID, remember: remember) }
    }

    private func submit(_ answers: [String: Any]?) async {
        await run {
            if let answers {
                try await model.answerQuestions(hostID: hostID, inputID: request.id, answers: answers)
            } else {
                try await model.approve(hostID: hostID, inputID: request.id, optionID: nil)
            }
        }
    }

    private func run(_ work: () async throws -> Void) async {
        busy = true
        defer { busy = false }
        do {
            try await work()
            WKInterfaceDevice.current().play(.success)
            dismiss()
        } catch {
            self.error = error.localizedDescription
            WKInterfaceDevice.current().play(.failure)
        }
    }
}

/// Deny / Allow as two big, separate tap targets, then "Always allow" for a shell
/// command the bridge can remember, then any other ACP options as smaller buttons.
/// With no options, a single "Dismiss" (answers `cancelled`).
///
/// Every button has an explicit style so each one is its own tap target even
/// when this sits inside a List row (default-style buttons in one row merge
/// into a single target).
struct ApprovalButtons: View {
    let request: PendingInput
    let busy: Bool
    let onChoose: (ApprovalOption?) -> Void
    /// Allow, and add the command to the bridge's approval rules.
    var onRemember: ((ApprovalOption) -> Void)? = nil

    private var allow: ApprovalOption? { request.allowOnce }
    private var deny: ApprovalOption? { request.rejectOnce }
    /// The bridge's own "Always allow" (exactly this command, any agent).
    private var rememberable: String? { onRemember == nil || allow == nil ? nil : request.alwaysAllowCommand }
    private var others: [ApprovalOption] {
        request.options.filter {
            $0.optionId != allow?.optionId && $0.optionId != deny?.optionId
                // One "always allow" is plenty on a watch: the bridge's, when it offers one.
                && !(rememberable != nil && $0.kind == "allow_always")
        }
    }

    var body: some View {
        VStack(spacing: 8) {
            if request.options.isEmpty {
                Button { onChoose(nil) } label: { Text("Dismiss") }
                    .buttonStyle(TileButtonStyle(minHeight: 44))
            } else {
                HStack(spacing: 8) {
                    if let deny { bigButton(deny, title: "Deny", icon: "xmark", tint: Theme.halt) }
                    if let allow { bigButton(allow, title: "Allow", icon: "checkmark", tint: Theme.ok) }
                }
                if let command = rememberable, let allow, let onRemember {
                    Button { onRemember(allow) } label: {
                        VStack(alignment: .leading, spacing: 1) {
                            Label("Always allow", systemImage: "checkmark.seal").font(.footnote.weight(.semibold))
                            Text(command).font(.system(.caption2, design: .monospaced)).foregroundStyle(.secondary).lineLimit(2)
                        }
                    }
                    .buttonStyle(TileButtonStyle(tint: Theme.ok, alignment: .leading))
                    .accessibilityLabel("Always allow \(command)")
                }
                ForEach(others) { option in
                    Button { onChoose(option) } label: {
                        Label(option.name, systemImage: icon(for: option.kind))
                            .font(.footnote)
                    }
                    .buttonStyle(TileButtonStyle(tint: option.isAllow ? Theme.ok : Theme.halt))
                }
            }
        }
        .disabled(busy)
        .overlay { if busy { ProgressView() } }
    }

    private func bigButton(_ option: ApprovalOption, title: String, icon: String, tint: Color) -> some View {
        Button { onChoose(option) } label: {
            VStack(spacing: 2) {
                Image(systemName: icon).font(.title2.bold())
                Text(title).font(.caption.bold())
            }
            .frame(maxWidth: .infinity, minHeight: 60)
        }
        .buttonStyle(.borderedProminent)
        .buttonBorderShape(.roundedRectangle(radius: 14))
        .tint(tint)
        .accessibilityLabel(option.name)
    }

    private func icon(for kind: String) -> String {
        switch kind {
        case "allow_once": "checkmark"
        case "allow_always": "checkmark.seal"
        case "reject_always": "hand.raised.slash"
        default: "xmark"
        }
    }
}
