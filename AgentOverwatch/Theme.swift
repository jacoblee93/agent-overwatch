import SwiftUI

extension AgentRing.Agent {
    /// The ring's view of a thread; nil for threads with no live agent.
    init?(_ t: ThreadSummary) {
        switch t.status {
        case .needsInput: self.init(id: t.id, state: .needsInput)
        // Interrupted (the agent process stopped mid-turn): resumable, so it's waiting on you.
        case .awaitingReply, .disconnected: self.init(id: t.id, state: .yourTurn)
        case .working, .starting: self.init(id: t.id, state: .working)
        default: return nil
        }
    }
}

extension ThreadStatus {
    var color: Color {
        switch self {
        case .needsInput, .awaitingReply, .disconnected: Theme.beacon
        case .working, .starting: Theme.signal
        case .error: Theme.halt
        case .done: Theme.ok
        default: .secondary
        }
    }
}

/// A small glyph for the kind of agent (Claude Code, Deep Agents, …), with its name for VoiceOver.
struct AgentIcon: View {
    let kind: AgentKind
    let name: String

    var body: some View {
        Image(systemName: kind.symbol)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(.secondary)
            .accessibilityLabel(name)
    }
}

/// A full-width, rounded tile: the same edges, corner radius and padding as the big Deny / Allow
/// buttons. (watchOS caps `.bordered` buttons' width, so those leave uneven margins.)
struct TileButtonStyle: ButtonStyle {
    var tint: Color? = nil
    /// Filled with the tint instead of a translucent wash.
    var prominent = false
    var alignment: Alignment = .center
    var minHeight: CGFloat = 40

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: minHeight, alignment: alignment)
            .foregroundStyle(prominent ? AnyShapeStyle(Theme.onBeacon) : AnyShapeStyle(tint ?? .primary))
            .background(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(prominent ? AnyShapeStyle(tint ?? Theme.beacon) : AnyShapeStyle((tint ?? .white).opacity(tint == nil ? 0.14 : 0.2)))
            )
            .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .opacity(configuration.isPressed ? 0.7 : 1)
    }
}
