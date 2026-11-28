import SwiftUI

/// The agent's questions (e.g. Claude's AskUserQuestion), answered with taps.
///
/// One pick-one question: tapping an option sends it right away. Otherwise options
/// toggle and Send sends them all. A question with a text field ("Other") also
/// takes a typed or dictated answer. Skip tells the agent you didn't answer.
struct QuestionForm: View {
    let request: PendingInput
    let busy: Bool
    /// The answers (`[field: value or [values]]`), or nil to skip.
    let onSubmit: ([String: Any]?) -> Void

    @State private var picks: [String: Set<String>] = [:]
    @State private var typed: [String: String] = [:]

    private var questions: [AgentQuestion] { request.questions ?? [] }
    /// One tap answers it: a single pick-one question.
    private var instant: Bool { questions.count == 1 && !questions[0].multiSelect && !questions[0].options.isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(questions) { q in
                VStack(alignment: .leading, spacing: 6) {
                    if let header = q.header { Text(header.uppercased()).font(.caption2.weight(.semibold)).foregroundStyle(.secondary) }
                    // A single question's text is the screen's title already.
                    if questions.count > 1 { Text(q.text).font(.footnote.weight(.semibold)) }
                    ForEach(q.options) { option in
                        optionButton(q, option)
                    }
                    if let field = q.textField {
                        TextField(q.options.isEmpty ? "Answer…" : "Other…", text: Binding(
                            get: { typed[field, default: ""] },
                            set: { typed[field] = $0 }
                        ))
                        .onSubmit { if instant || questions.count == 1 { send() } }
                    }
                }
            }
            HStack(spacing: 8) {
                Button { onSubmit(nil) } label: { Text("Skip") }
                    .buttonStyle(TileButtonStyle())
                if !instant {
                    Button { send() } label: { Text("Send").font(.body.weight(.semibold)) }
                        .buttonStyle(TileButtonStyle(tint: Theme.beacon, prominent: true))
                        .disabled(!hasAnswer)
                        .opacity(hasAnswer ? 1 : 0.4)
                }
            }
        }
        .disabled(busy)
        .overlay { if busy { ProgressView() } }
    }

    private func optionButton(_ q: AgentQuestion, _ option: AgentQuestion.Option) -> some View {
        let selected = picks[q.id, default: []].contains(option.value)
        return Button {
            if instant {
                onSubmit([q.id: option.value])
            } else if q.multiSelect {
                picks[q.id, default: []].formSymmetricDifference([option.value])
            } else {
                picks[q.id] = selected ? [] : [option.value]
            }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                if !instant {
                    Image(systemName: selected ? (q.multiSelect ? "checkmark.square.fill" : "checkmark.circle.fill") : (q.multiSelect ? "square" : "circle"))
                        .foregroundStyle(selected ? Theme.beacon : .secondary)
                }
                VStack(alignment: .leading, spacing: 1) {
                    Text(option.label).font(.footnote.weight(.semibold)).foregroundStyle(.primary)
                    if let d = option.description { Text(d).font(.caption2).foregroundStyle(.secondary).lineLimit(3) }
                }
            }
        }
        .buttonStyle(TileButtonStyle(tint: selected ? Theme.beacon : nil, alignment: .leading, minHeight: 44))
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var hasAnswer: Bool { !answers.isEmpty }

    private var answers: [String: Any] { AgentQuestion.answers(questions, picks: picks, typed: typed) }

    private func send() {
        guard hasAnswer else { return }
        onSubmit(answers)
    }
}
