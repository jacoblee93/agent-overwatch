import SwiftUI

/// What's happening with the code that was just scanned, from the hand-off to the watch's answer.
struct PairingSheet: View {
    @Environment(WatchLink.self) private var link
    @Environment(\.dismiss) private var dismiss

    private enum StepState { case done, active, upcoming }

    var body: some View {
        if let attempt = link.attempt {
            ScrollView {
                VStack(spacing: 24) {
                    icon(attempt)
                        .frame(height: 64)
                        .padding(.top, 36)
                    VStack(spacing: 8) {
                        Text(Self.title(attempt)).font(.title2.weight(.semibold))
                        Text(LocalizedStringKey(detail(attempt))).foregroundStyle(.secondary)
                    }
                    .multilineTextAlignment(.center)
                    switch attempt.phase {
                    case .sending, .waitingForWatch: steps(.active, .upcoming)
                    case .pairing, .unconfirmed: steps(.done, .active)
                    case .paired: steps(.done, .done)
                    case .failed:
                        if attempt.link != nil {
                            Text("For a new code, run `overwatch pair` on your Mac again and scan it.")
                                .font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        }
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 24)
            }
            .safeAreaInset(edge: .bottom) { buttons(attempt).padding(24) }
            .animation(.default, value: attempt.phase)
            .sensoryFeedback(trigger: attempt.phase) { _, phase in
                switch phase {
                case .paired: .success
                case .failed: .error
                default: nil
                }
            }
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
    }

    static func title(_ attempt: PairingAttempt) -> String {
        switch attempt.phase {
        case .sending: "Sending to your watch…"
        case .waitingForWatch: "Open AgentOverwatch on your watch"
        case .pairing: "Pairing with \(attempt.name)…"
        case .unconfirmed: "Check your watch"
        case .paired: "Paired with \(attempt.name)"
        case .failed: "Couldn't pair"
        }
    }

    private func detail(_ attempt: PairingAttempt) -> String {
        switch attempt.phase {
        case .sending: "Keep AgentOverwatch open on your watch."
        case .waitingForWatch: "It pairs on its own once it's open. The code works for 5 minutes."
        case .pairing: "This usually takes a few seconds, but can take a minute or two if your Mac's address is new."
        case .unconfirmed: "Your watch got the code, but hasn't said how it went. Open AgentOverwatch there to see."
        case .paired: "Your threads are on your watch now."
        case let .failed(reason): reason
        }
    }

    @ViewBuilder private func icon(_ attempt: PairingAttempt) -> some View {
        switch attempt.phase {
        case .sending, .pairing: ProgressView().controlSize(.extraLarge)
        case .waitingForWatch, .unconfirmed: symbol("applewatch.radiowaves.left.and.right", .beacon)
        case .paired: symbol("checkmark.circle.fill", .green)
        case .failed: symbol("exclamationmark.triangle.fill", .red)
        }
    }

    private func symbol(_ name: String, _ color: Color) -> some View {
        Image(systemName: name).font(.system(size: 52)).foregroundStyle(color).accessibilityHidden(true)
    }

    /// Scanned, handed to the watch, paired.
    private func steps(_ sent: StepState, _ paired: StepState) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            row("Code scanned", .done)
            row("Watch has the code", sent)
            row("Paired", paired)
        }
    }

    private func row(_ text: String, _ state: StepState) -> some View {
        HStack(spacing: 10) {
            switch state {
            case .done: Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
            case .active: Image(systemName: "circle.dotted").foregroundStyle(Color.beacon)
            case .upcoming: Image(systemName: "circle").foregroundStyle(.tertiary)
            }
            Text(text).foregroundStyle(state == .upcoming ? .secondary : .primary)
        }
        .accessibilityElement(children: .combine)
        .accessibilityValue(state == .done ? "Done" : "Not yet")
    }

    @ViewBuilder private func buttons(_ attempt: PairingAttempt) -> some View {
        VStack(spacing: 12) {
            if case .failed = attempt.phase, attempt.link != nil {
                Button { link.retry() } label: { Text("Try Again").foregroundStyle(.black).frame(maxWidth: .infinity) }
                    .buttonStyle(.borderedProminent)
            }
            if attempt.isFinished {
                Button { dismiss() } label: { Text(attempt.phase == .paired ? "Done" : "Close").frame(maxWidth: .infinity) }
                    .buttonStyle(.bordered)
            }
        }
        .controlSize(.large)
    }
}
