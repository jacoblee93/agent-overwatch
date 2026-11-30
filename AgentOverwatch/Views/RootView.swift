import SwiftUI
import WatchKit

struct RootView: View {
    @Environment(AppModel.self) private var model
    @State private var refreshing = false

    var body: some View {
        List {
            phonePairingSection
            if model.hosts.isEmpty {
                onboarding
            } else {
                // What needs you comes first, so it's on screen without scrolling.
                agentsHeader
                ForEach(model.hostProblems, id: \.host.id) { item in
                    Section {
                        HostProblemView(host: item.host, problem: item.problem, lastUpdated: item.lastUpdated)
                    }
                }
                ForEach(model.reconnectingHosts) { host in
                    Label("Reconnecting to \(host.name)…", systemImage: "arrow.triangle.2.circlepath")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                inboxSection
                newThreadButton
                workingSection
                Section {
                    NavigationLink(value: Route.threads) {
                        LabeledContent {
                            Text("\(model.allThreads.count)")
                        } label: {
                            Label("All threads", systemImage: "list.bullet")
                        }
                    }
                    if model.hosts.contains(where: { model.overview(for: $0.id)?.integrations?.github == true }) {
                        NavigationLink(value: Route.github) {
                            Label("Pull requests", systemImage: "arrow.triangle.pull")
                        }
                    }
                    if model.hosts.contains(where: { model.overview(for: $0.id)?.integrations?.linear == true }) {
                        NavigationLink(value: Route.linear) {
                            Label("Linear", systemImage: "checklist")
                        }
                    }
                    NavigationLink(value: Route.hosts) {
                        Label("Hosts", systemImage: "desktopcomputer")
                    }
                }
            }
        }
        .navigationTitle("AgentOverwatch")
        .refreshable { await model.refreshAll() }
        .toolbar {
            if !model.hosts.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await refresh() }
                    } label: {
                        if refreshing { ProgressView() } else { Image(systemName: "arrow.clockwise") }
                    }
                    .disabled(refreshing)
                    .accessibilityLabel("Refresh")
                }
            }
        }
    }

    private func refresh() async {
        refreshing = true
        defer { refreshing = false }
        await model.refreshAll()
        WKInterfaceDevice.current().play(.click)
    }

    // MARK: Sections

    /// First run: what to do on the Mac, then pair.
    @ViewBuilder private var onboarding: some View {
        Section {
            VStack(alignment: .leading, spacing: 8) {
                AgentRing(agents: []).frame(width: 44, height: 44)
                Text("Connect your Mac").font(.headline)
                Text("Set up the bridge on your Mac: the AgentOverwatch app on your iPhone walks you through it. You'll need Node.js and a free Tailscale account. Then run `overwatch pair`, scan its QR code with your iPhone's camera, and keep this app open.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            .listRowBackground(Color.clear)
        }
        Section {
            NavigationLink(value: Route.addHost) {
                Label("Type a code instead", systemImage: "keyboard")
            }
        }
    }

    /// A pairing the iPhone app handed over (from `overwatch pair`'s QR code).
    @ViewBuilder private var phonePairingSection: some View {
        if let state = model.phonePairing {
            Section {
                switch state {
                case let .pairing(name):
                    HStack(spacing: 8) {
                        ProgressView().frame(width: 18, height: 18)
                        Text("Pairing with \(name)…").font(.footnote)
                    }
                case let .paired(name):
                    Label("Paired with \(name)", systemImage: "checkmark.circle.fill")
                        .font(.footnote).foregroundStyle(Theme.ok)
                case let .failed(message):
                    VStack(alignment: .leading, spacing: 4) {
                        Label("Couldn't pair", systemImage: "exclamationmark.triangle.fill")
                            .font(.footnote.weight(.semibold)).foregroundStyle(Theme.halt)
                        Text(message).font(.caption2).foregroundStyle(.secondary)
                        Text("Run `overwatch pair` again and rescan.").font(.caption2).foregroundStyle(.secondary)
                    }
                }
            }
        }
    }

    /// The live agent ring (the app icon, with one gap per running agent) and a one-line summary.
    @ViewBuilder private var agentsHeader: some View {
        let snapshot = model.agentSnapshot
        Section {
            HStack(spacing: 10) {
                AgentRing(agents: snapshot.agents).frame(width: 54, height: 54)
                VStack(alignment: .leading, spacing: 1) {
                    Text(snapshot.headline).font(.headline)
                    Text(snapshot.detail)
                        .font(.caption2)
                        .foregroundStyle(snapshot.waitingCount > 0 ? Theme.beacon : .secondary)
                }
            }
            .listRowBackground(Color.clear)
        }
    }

    @ViewBuilder private var newThreadButton: some View {
        Section {
            NavigationLink(value: Route.newThread) {
                Label("New thread", systemImage: "plus")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(Theme.onBeacon)
                    .frame(maxWidth: .infinity)
            }
            .listRowBackground(Capsule().fill(Theme.beacon))
        }
    }

    @ViewBuilder private var inboxSection: some View {
        let inbox = model.inbox
        if !inbox.isEmpty {
            Section {
                ForEach(inbox) { item in
                    InboxRow(item: item)
                        .swipeActions(edge: .trailing) {
                            if let (hostID, threadID) = item.resolvableThread {
                                Button {
                                    Task { await markDone(hostID, threadID) }
                                } label: {
                                    Label("Done", systemImage: "checkmark")
                                }
                                .tint(Theme.ok)
                            }
                        }
                }
            } header: {
                Text("Needs you · \(inbox.count)")
            } footer: {
                if inbox.contains(where: { $0.resolvableThread != nil }) {
                    Text("Swipe left on a thread to mark it done.")
                }
            }
        } else if !model.hostProblems.isEmpty {
            Section {
                Label("Nothing new from reachable hosts", systemImage: "ellipsis.circle")
                    .foregroundStyle(.secondary)
                    .font(.footnote)
            }
        }
    }

    /// Agents running right now (the ones not waiting on you).
    @ViewBuilder private var workingSection: some View {
        let working = model.allThreads.filter { $0.thread.status == .working || $0.thread.status == .starting }
        if !working.isEmpty {
            Section("Working") {
                ForEach(working, id: \.thread.id) { row in
                    NavigationLink(value: Route.thread(hostID: row.host.id, threadID: row.thread.id)) {
                        ThreadRow(thread: row.thread, hostName: model.hosts.count > 1 ? row.host.name : nil)
                    }
                }
            }
        }
    }

    private func markDone(_ hostID: UUID, _ threadID: String) async {
        do {
            try await model.markDone(hostID: hostID, threadID: threadID)
            WKInterfaceDevice.current().play(.success)
        } catch {
            WKInterfaceDevice.current().play(.failure)
        }
    }
}

extension InboxItem {
    /// The thread behind a "your turn" or error row, which "Done" resolves.
    var resolvableThread: (UUID, String)? {
        switch self {
        case .input: nil
        case let .reply(h, t), let .failed(h, t): (h, t.id)
        }
    }
}

struct InboxRow: View {
    let item: InboxItem

    var body: some View {
        switch item {
        case let .input(hostID, p):
            NavigationLink(value: Route.input(hostID: hostID, p)) {
                row(kind: p.agentKind, agent: p.agentName, status: p.isQuestion ? "Has a question" : "Needs approval", color: Theme.beacon,
                    title: p.threadTitle, detail: p.title)
            }
        case let .reply(hostID, t):
            NavigationLink(value: Route.thread(hostID: hostID, threadID: t.id)) {
                row(kind: t.agentKind, agent: t.agentName, status: t.status == .disconnected ? "Interrupted" : "Your turn", color: Theme.beacon,
                    title: t.title, detail: t.preview, summary: t.turnSummary, age: t.updatedDate)
            }
        case let .failed(hostID, t):
            NavigationLink(value: Route.thread(hostID: hostID, threadID: t.id)) {
                row(kind: t.agentKind, agent: t.agentName, status: "Error", color: Theme.halt,
                    title: t.title, detail: t.error ?? "Error", age: t.updatedDate)
            }
        }
    }

    /// Thread title first; the agent is just an icon.
    private func row(kind: AgentKind, agent: String, status: String, color: Color, title: String, detail: String, summary: String? = nil, age: Date? = nil) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 4) {
                AgentIcon(kind: kind, name: agent)
                Text(status).foregroundStyle(color).lineLimit(1)
                Spacer(minLength: 4)
                if let age { Text(shortAge(age)).foregroundStyle(.secondary) }
            }
            .font(.caption2)
            Text(title).font(.headline).lineLimit(2)
            Text(detail).font(.caption2).foregroundStyle(.secondary).lineLimit(2)
            if let summary {
                Text(summary).font(.caption2).foregroundStyle(Theme.signal).lineLimit(1)
            }
        }
    }
}
