import SwiftUI
import UIKit

/// Everything needed on the Mac, in the app itself rather than behind a link: the bridge,
/// the projects it may run in, and Tailscale Funnel so the watch can reach it from anywhere.
struct SetupGuideView: View {
    var body: some View {
        List {
            Section {
                Text("Your watch talks straight to a small, open-source program on your Mac, the **bridge**. These steps install it and give your Mac an address your watch can reach from anywhere. It takes about 10 minutes, once.")
                    .font(.subheadline)
                ShareLink(item: SetupGuide.plainText, subject: Text("AgentOverwatch: set up your Mac")) {
                    Label("Send these steps to your Mac", systemImage: "square.and.arrow.up")
                }
            } footer: {
                Text("AirDrop or email them to yourself, so you can copy the commands on your Mac.")
            }

            Section("What you need") {
                need("laptopcomputer", "A Mac with **Node.js 22.18 or later**.", link: ("Get Node.js", "https://nodejs.org"))
                need("network", "A free **Tailscale** account. It gives your Mac a public address for the watch, and traffic stays end-to-end encrypted.", link: ("Get Tailscale", "https://tailscale.com/download"))
                need("terminal", "A coding agent signed in on the Mac. Claude Code works out of the box; others that speak ACP can be added.", link: nil)
            }

            ForEach(Array(SetupGuide.steps.enumerated()), id: \.offset) { index, step in
                Section {
                    Text(step.detail).font(.subheadline)
                    ForEach(step.commands, id: \.self) { CommandRow(command: $0) }
                    if let note = step.note {
                        Text(note).font(.footnote).foregroundStyle(.secondary)
                    }
                } header: {
                    Text("\(index + 1). \(step.title)")
                }
            }
        }
        .navigationTitle("Set up your Mac")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func need(_ symbol: String, _ text: LocalizedStringKey, link: (String, String)?) -> some View {
        Label {
            VStack(alignment: .leading, spacing: 4) {
                Text(text).font(.subheadline)
                if let link, let url = URL(string: link.1) {
                    Link(link.0, destination: url).font(.subheadline.weight(.semibold))
                }
            }
        } icon: {
            Image(systemName: symbol)
        }
    }
}

/// A command to type on the Mac, with a button that copies it.
struct CommandRow: View {
    let command: String
    @State private var copied = false

    var body: some View {
        HStack(alignment: .center, spacing: 8) {
            Text(command)
                .font(.footnote.monospaced())
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                UIPasteboard.general.string = command
                copied = true
                Task {
                    try? await Task.sleep(for: .seconds(1.5))
                    copied = false
                }
            } label: {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                    .frame(width: 28, height: 28)
            }
            .buttonStyle(.borderless)
            .accessibilityLabel(copied ? "Copied" : "Copy command")
        }
        .padding(.vertical, 2)
    }
}

enum SetupGuide {
    struct Step {
        let title: String
        let detail: LocalizedStringKey
        let plainDetail: String
        let commands: [String]
        var note: LocalizedStringKey?
        var plainNote: String?
    }

    static let steps: [Step] = [
        Step(
            title: "Install the bridge",
            detail: "In Terminal on your Mac:",
            plainDetail: "In Terminal on your Mac:",
            commands: ["npm install -g @jacoblee93/agent-overwatch", "overwatch init"]
        ),
        Step(
            title: "Choose your projects",
            detail: "The watch can only start agents in folders you add. Run this in each project folder:",
            plainDetail: "The watch can only start agents in folders you add. Run this in each project folder:",
            commands: ["cd ~/code/my-project && overwatch dirs add"]
        ),
        Step(
            title: "Run it in the background",
            detail: "It starts when you log in, and restarts if it crashes.",
            plainDetail: "It starts when you log in, and restarts if it crashes.",
            commands: ["overwatch daemon start"]
        ),
        Step(
            title: "Make your Mac reachable",
            detail: "Install **Tailscale** on your Mac and sign in. In its settings, turn on **Launch at login**. Then forward the bridge's two ports with **Tailscale Funnel**:",
            plainDetail: "Install Tailscale on your Mac (https://tailscale.com/download) and sign in. In its settings, turn on Launch at login. Then forward the bridge's two ports with Tailscale Funnel:",
            commands: [
                "tailscale funnel --bg --tcp=443 tcp://localhost:7879",
                "tailscale funnel --bg --tcp=8443 tcp://localhost:7880",
            ],
            note: "Or skip these: `overwatch pair` offers to run them, and picks other ports if yours are taken. Already using port 443 for something else (`tailscale funnel status`)? Use `--tcp=10000` in the first one. The first time, Tailscale prints a link to turn on Funnel: open it, approve, and run the command again. If `tailscale` isn't found, it's at /Applications/Tailscale.app/Contents/MacOS/Tailscale.",
            plainNote: "Or skip these: `overwatch pair` offers to run them, and picks other ports if yours are taken. Already using port 443 for something else (`tailscale funnel status`)? Use `--tcp=10000` in the first one. The first time, Tailscale prints a link to turn on Funnel: open it, approve, and run the command again. If `tailscale` isn't found, it's at /Applications/Tailscale.app/Contents/MacOS/Tailscale."
        ),
        Step(
            title: "Check it",
            detail: "This checks that the bridge is running and that your watch can reach it, and says how to fix anything that's off.",
            plainDetail: "This checks that the bridge is running and that your watch can reach it, and says how to fix anything that's off.",
            commands: ["overwatch doctor"]
        ),
        Step(
            title: "Pair your watch",
            detail: "Open AgentOverwatch on your watch. On your Mac, run this, then tap **Scan Code** on this app's first screen and point it at the QR code.",
            plainDetail: "Open AgentOverwatch on your watch. On your Mac, run this, then tap Scan Code in the AgentOverwatch app on your iPhone and point it at the QR code.",
            commands: ["overwatch pair"]
        ),
    ]

    static var plainText: String {
        var lines = [
            "AgentOverwatch: set up your Mac",
            "",
            "You need: Node.js 22.18 or later (https://nodejs.org), a free Tailscale account (https://tailscale.com/download), and a coding agent such as Claude Code signed in.",
        ]
        for (index, step) in steps.enumerated() {
            lines.append("")
            lines.append("\(index + 1). \(step.title)")
            lines.append(step.plainDetail)
            lines.append(contentsOf: step.commands.map { "    \($0)" })
            if let note = step.plainNote { lines.append(note) }
        }
        return lines.joined(separator: "\n")
    }
}

#Preview {
    NavigationStack { SetupGuideView() }
}
