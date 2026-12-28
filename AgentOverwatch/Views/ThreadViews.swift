import SwiftUI
import WatchKit

struct ThreadListView: View {
    @Environment(AppModel.self) private var model
    @AppStorage("showOutsideThreads") private var showOutside = false
    @State private var outside: [(host: Host, thread: OutsideThread)] = []
    @State private var loadingOutside = false
    /// Hosts or agents that couldn't be asked, and why.
    @State private var outsideProblems: [String] = []

    var body: some View {
        let rows = model.allThreads
        let active = rows.filter { $0.thread.status != .done }
        let done = rows.filter { $0.thread.status == .done }
        List {
            if rows.isEmpty {
                Text("No threads yet. Start one from the home screen.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if !active.isEmpty {
                Section("Active") {
                    ForEach(active, id: \.thread.id) { row in
                        link(row)
                            .swipeActions(edge: .trailing) {
                                if row.thread.status.canMarkDone {
                                    Button {
                                        Task { try? await model.markDone(hostID: row.host.id, threadID: row.thread.id) }
                                    } label: {
                                        Label("Done", systemImage: "checkmark")
                                    }
                                    .tint(Theme.ok)
                                }
                            }
                    }
                }
            }
            if !done.isEmpty {
                Section("Done") {
                    ForEach(done, id: \.thread.id) { row in
                        link(row)
                            .swipeActions(edge: .trailing) {
                                Button(role: .destructive) {
                                    Task { await delete(row.host.id, row.thread.id) }
                                } label: {
                                    Label("Delete", systemImage: "trash")
                                }
                            }
                    }
                }
            }
            outsideSection
        }
        .navigationTitle("Threads")
        .refreshable {
            await model.refreshAll()
            await loadOutside()
        }
        .task(id: showOutside) { await loadOutside() }
    }

    /// Threads started outside AgentOverwatch, when you've asked to see them. Off by default:
    /// listing them starts every agent on the host.
    @ViewBuilder private var outsideSection: some View {
        Section {
            Toggle("Show threads from elsewhere", isOn: $showOutside).font(.footnote)
            if showOutside {
                ForEach(outside, id: \.thread.id) { row in
                    NavigationLink(value: Route.outsideThread(hostID: row.host.id, row.thread)) {
                        OutsideThreadRow(thread: row.thread, hostName: model.hosts.count > 1 ? row.host.name : nil)
                    }
                }
                if loadingOutside && outside.isEmpty {
                    HStack {
                        ProgressView().frame(width: 20)
                        Text("Asking your agents…").font(.footnote).foregroundStyle(.secondary)
                    }
                } else if outside.isEmpty && outsideProblems.isEmpty {
                    Text("None in the directories you allow.").font(.footnote).foregroundStyle(.secondary)
                }
                ForEach(outsideProblems, id: \.self) { Text($0).font(.caption2).foregroundStyle(.secondary) }
            }
        } footer: {
            if !showOutside { Text("Ones you started in an agent's own app, a terminal or an editor.") }
        }
    }

    private func loadOutside() async {
        guard showOutside else { return }
        loadingOutside = true
        defer { loadingOutside = false }
        var found: [(host: Host, thread: OutsideThread)] = []
        var problems: [String] = []
        for host in model.hosts {
            guard let client = model.client(for: host.id) else { continue }
            do {
                let r = try await client.outsideThreads()
                found += r.sessions.map { (host, $0) }
                problems += r.failed.map { "Couldn't ask \($0)." }
            } catch BridgeError.http(404, _) {
                problems.append("The bridge on \(host.name) is too old for this. Update it (see the README).")
            } catch {
                if Task.isCancelled { return } // you left, or turned it off
                model.dropConnectionIfDead(error, hostID: host.id)
                problems.append("\(host.name): \(error.localizedDescription)")
            }
        }
        outside = found.sorted { $0.thread.updatedAt > $1.thread.updatedAt }
        outsideProblems = problems
    }

    private func link(_ row: (host: Host, thread: ThreadSummary)) -> some View {
        NavigationLink(value: Route.thread(hostID: row.host.id, threadID: row.thread.id)) {
            ThreadRow(thread: row.thread, hostName: model.hosts.count > 1 ? row.host.name : nil)
        }
    }

    private func delete(_ hostID: UUID, _ threadID: String) async {
        _ = try? await model.client(for: hostID)?.close(threadId: threadID)
        await model.refresh(hostID)
    }
}

/// "now", "5m", "3h", "2d": short enough to share a line with the status.
func shortAge(_ date: Date, now: Date = .now) -> String {
    let s = max(0, now.timeIntervalSince(date))
    switch s {
    case ..<60: return "now"
    case ..<3600: return "\(Int(s / 60))m"
    case ..<86400: return "\(Int(s / 3600))h"
    default: return "\(Int(s / 86400))d"
    }
}

struct ThreadRow: View {
    let thread: ThreadSummary
    let hostName: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 4) {
                Image(systemName: thread.status.symbol).foregroundStyle(thread.status.color)
                Text(thread.statusLabel).foregroundStyle(thread.status.color).lineLimit(1)
                Spacer(minLength: 4)
                Text(shortAge(thread.updatedDate)).foregroundStyle(.secondary)
            }
            .font(.caption2)
            Text(thread.title).font(.headline).lineLimit(2)
            HStack(spacing: 4) {
                AgentIcon(kind: thread.agentKind, name: thread.agentName)
                Text([thread.directoryName, hostName].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                if thread.branch != nil {
                    Image(systemName: "arrow.triangle.branch")
                        .font(.caption2).foregroundStyle(.secondary)
                        .accessibilityLabel("Own branch")
                }
            }
        }
    }
}

struct OutsideThreadRow: View {
    let thread: OutsideThread
    let hostName: String?

    var body: some View {
        // Agents that work remotely have no directory: theirs is just the agent's name again.
        let place = [thread.directoryName == thread.agentName ? nil : thread.directoryName, hostName].compactMap { $0 }
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 4) {
                AgentIcon(kind: thread.agentKind, name: thread.agentName)
                Text(thread.agentName).lineLimit(1)
                Spacer(minLength: 4)
                Text(shortAge(thread.updatedDate))
            }
            .font(.caption2).foregroundStyle(.secondary)
            Text(thread.title).font(.headline).lineLimit(2)
            if !place.isEmpty {
                Text(place.joined(separator: " · ")).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
            }
        }
    }
}

/// Opens a thread from elsewhere on the bridge, then shows it like any other.
struct OutsideThreadView: View {
    let hostID: UUID
    let thread: OutsideThread

    @Environment(AppModel.self) private var model
    @State private var threadID: String?
    @State private var error: String?

    var body: some View {
        if let threadID {
            ThreadDetailView(hostID: hostID, threadID: threadID)
        } else {
            List {
                Text(thread.title).font(.headline).listRowBackground(Color.clear)
                if let error {
                    Text(error).font(.footnote).foregroundStyle(Theme.halt)
                    Button("Try again") { Task { await open() } }
                } else {
                    HStack {
                        ProgressView().frame(width: 20)
                        Text("Loading from \(thread.agentName)…").font(.footnote).foregroundStyle(.secondary)
                    }
                }
            }
            .navigationTitle("Thread")
            .task { await open() }
        }
    }

    private func open() async {
        guard let client = model.client(for: hostID) else { error = "Host not configured"; return }
        error = nil
        do {
            threadID = try await client.openOutside(thread).id
        } catch {
            if Task.isCancelled { return }
            model.dropConnectionIfDead(error, hostID: hostID)
            self.error = error.localizedDescription
        }
    }
}

struct ThreadDetailView: View {
    let hostID: UUID
    let threadID: String

    @Environment(AppModel.self) private var model
    @State private var detail: ThreadDetail?
    @State private var error: String?
    @State private var draft = ""
    @State private var busy = false
    @State private var confirmClose = false
    @State private var showThoughts = false
    /// The row whose end is on screen, if it's the thread's last row: only then do new messages
    /// scroll the view. An id, not a flag, so the old last row going away can't clear it after the
    /// new last row has appeared.
    @State private var visibleEnd: String?
    private static let pendingID = "thread-pending"

    /// Changes when there's something new at the end: a message or tool call, or a pending input.
    private var followKey: String? {
        guard let detail else { return nil }
        return "\(detail.transcript.last?.id ?? "")|\(detail.pendingInput?.id ?? "")"
    }
    @Environment(\.dismiss) private var dismiss

    private let quickReplies = ["Continue", "Yes, go ahead", "No"]

    var body: some View {
        ScrollViewReader { proxy in
            List {
                if let detail {
                    header(detail)
                    Section {
                        let items = visibleItems(detail)
                        ForEach(items) { item in
                            TranscriptRow(item: item).id(item.id)
                                .listRowBackground(item.kind == .user ? AnyView(RoundedRectangle(cornerRadius: 14).fill(Theme.beacon.opacity(0.16))) : nil)
                                .overlay(alignment: .bottom) {
                                    if detail.pendingInput == nil && item.id == items.last?.id { bottomTracker(item.id) }
                                }
                        }
                    }
                    // What it's waiting on goes after the latest message (where following the thread
                    // lands), not above the transcript, where appearing would push it down.
                    if let pending = detail.pendingInput {
                        Section(pending.isQuestion ? "Question" : "Needs approval") {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(pending.title).font(.headline)
                                if let d = pending.detail, !pending.isQuestion {
                                    Text(d).font(.system(.caption2, design: .monospaced)).lineLimit(6)
                                }
                            }
                            .id(Self.pendingID) // on the row: a List only scrolls to rows
                            // Its own row, so the buttons aren't merged with the text above.
                            Group {
                                if pending.isQuestion {
                                    QuestionForm(request: pending, busy: busy) { answers in
                                        Task { await submit(pending, answers) }
                                    }
                                } else {
                                    ApprovalButtons(request: pending, busy: busy, onChoose: { option in
                                        Task { await answer(pending, option) }
                                    }, onRemember: { option in
                                        Task { await answer(pending, option, remember: true) }
                                    })
                                }
                            }
                            .listRowBackground(Color.clear)
                            .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
                            .overlay(alignment: .bottom) { bottomTracker(Self.pendingID) }
                        }
                    }
                    actions(detail)
                } else if let error {
                    Text(error).foregroundStyle(Theme.halt)
                } else {
                    ProgressView()
                }
            }
            // Follow the thread (a new message, or something waiting on you) only while you're at the
            // bottom; if you've scrolled up to read, stay put.
            .onChange(of: followKey) { old, _ in
                guard visibleEnd != nil || old == nil else { return }
                // Something waiting on you: show it from its title (with its buttons) rather than the very end.
                withAnimation {
                    if detail?.pendingInput != nil { proxy.scrollTo(Self.pendingID, anchor: .top) }
                    else if let detail, let last = visibleItems(detail).last { proxy.scrollTo(last.id, anchor: .bottom) }
                }
            }
        }
        .navigationTitle("Thread")
        .task(id: model.overview(for: hostID)?.version) { await load() }
        .confirmationDialog("Delete this thread?", isPresented: $confirmClose) {
            Button("Delete thread", role: .destructive) { Task { await close() } }
        } message: {
            Text(detail?.branch != nil
                ? "Stops the agent and removes the thread and its worktree. Uncommitted or unmerged work is kept, and so is the branch."
                : "Stops the agent and removes the thread. To keep it, mark it done instead.")
        }
    }

    /// On the thread's last row: visible while you're at the bottom, and only then do new messages
    /// scroll the view. An overlay rather than a row of its own, which a watch list pads into a gap.
    private func bottomTracker(_ id: String) -> some View {
        Color.clear.frame(height: 1)
            .onAppear { visibleEnd = id }
            .onDisappear { if visibleEnd == id { visibleEnd = nil } }
    }

    @ViewBuilder private func header(_ d: ThreadDetail) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Label(d.pendingInput?.isQuestion == true ? "Has a question" : d.status.label, systemImage: d.pendingInput?.isQuestion == true ? "questionmark.bubble.fill" : d.status.symbol)
                .font(.caption2).foregroundStyle(d.status.color)
            Text(d.title).font(.headline)
            Text(([d.directoryName] + d.settings.filter { $0.category != "mode" }.map { $0.optionName($0.currentValue) }).joined(separator: " · "))
                .font(.caption2).foregroundStyle(.secondary).lineLimit(2)
            if let branch = d.branch {
                Label(branch, systemImage: "arrow.triangle.branch")
                    .font(.caption2).foregroundStyle(.secondary).lineLimit(2)
            }
        }
        .listRowBackground(Color.clear)
    }

    /// PRs and Linear issues this thread is about or produced; PRs show live CI/review status.
    @ViewBuilder private func linked(_ d: ThreadDetail) -> some View {
        let prIDs = Set(d.pullRequests.map(\.id))
        let others = d.links.filter { !($0.kind == "github_pr" && prIDs.contains($0.id)) }
        if !d.pullRequests.isEmpty || !others.isEmpty {
            Section("Linked") {
                ForEach(d.pullRequests) { pr in
                    NavigationLink(value: Route.pullRequest(hostID: hostID, pr)) { PullRequestRow(pr: pr, compact: true) }
                }
                ForEach(others) { link in
                    Label(link.id, systemImage: link.kind == "github_pr" ? "arrow.triangle.pull" : "checklist")
                        .font(.footnote).foregroundStyle(.secondary).lineLimit(1)
                }
            }
        }
    }

    @ViewBuilder private func actions(_ d: ThreadDetail) -> some View {
        if d.canReply {
            Section {
                if d.status == .disconnected {
                    // The agent stopped mid-turn (bridge restart, crash): its session resumes on the next message.
                    Button {
                        Task { await send("Continue where you left off.") }
                    } label: {
                        Label("Resume", systemImage: "play.fill")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(Theme.onBeacon)
                            .frame(maxWidth: .infinity)
                    }
                    .listRowBackground(Capsule().fill(Theme.beacon))
                    .disabled(busy)
                }
                TextField(d.status == .done ? "Reply to pick it back up…" : "Reply…", text: $draft)
                    .onSubmit { Task { await send(draft) } }
                    .disabled(busy)
                ForEach(quickReplies, id: \.self) { reply in
                    Button(reply) { Task { await send(reply) } }
                        .font(.footnote)
                        .disabled(busy)
                }
            } footer: {
                if d.status == .opened {
                    Text("Replying adds it to your threads. Wait if it's still running somewhere else.")
                }
            }
        }
        // Below the reply box, so a linked PR doesn't push it a screen further down.
        linked(d)
        if d.status.canMarkDone || d.status.isBusy {
            Section {
                if d.status.canMarkDone {
                    Button {
                        Task { await markDone() }
                    } label: {
                        Label("Mark done", systemImage: "checkmark.circle")
                            .foregroundStyle(Theme.ok)
                    }
                    .disabled(busy)
                }
                if d.status.isBusy {
                    Button(role: .destructive) {
                        Task { await cancel() }
                    } label: {
                        Label("Stop", systemImage: "stop.circle")
                    }
                    .disabled(busy)
                }
            }
        }
        Section {
            ForEach(d.settings) { setting in
                Picker(setting.label, selection: Binding(
                    get: { setting.currentValue },
                    set: { value in Task { await change(setting, to: value) } }
                )) {
                    ForEach(setting.options) { Text($0.name).tag($0.value) }
                }
                .disabled(busy || !d.canChangeSettings)
            }
            Toggle("Show thinking", isOn: $showThoughts).font(.footnote)
        } header: {
            if !d.settings.isEmpty { Text("Settings") }
        }
        // One you're only reading isn't on your list, so there's nothing to delete.
        if d.status != .opened {
            Section {
                Button(role: .destructive) { confirmClose = true } label: {
                    Label("Delete thread", systemImage: "trash")
                }
            }
        }
    }

    private func visibleItems(_ d: ThreadDetail) -> [TranscriptItem] {
        d.transcript.filter { showThoughts || $0.kind != .thought }
    }

    private func load() async {
        guard let client = model.client(for: hostID) else { error = "Host not configured"; return }
        do {
            // Keep what's on screen in place: fetch enough to include everything already shown,
            // and start from the same first message, so new ones only ever add at the bottom
            // (a fixed "latest 80" window would drop a row off the top for each new one).
            let shown = detail?.transcript ?? []
            var fresh = try await client.thread(threadID, limit: min(400, max(80, shown.count + 40)))
            if let first = shown.first?.id, let start = fresh.transcript.firstIndex(where: { $0.id == first }) {
                fresh.transcript = Array(fresh.transcript[start...])
            }
            detail = fresh
            error = nil
        } catch {
            if detail == nil { self.error = error.localizedDescription }
        }
    }

    private func send(_ text: String) async {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty else { return }
        busy = true
        defer { busy = false }
        do {
            try await model.reply(hostID: hostID, threadID: threadID, text: body)
            draft = ""
            WKInterfaceDevice.current().play(.click)
            await load()
        } catch {
            self.error = error.localizedDescription
            WKInterfaceDevice.current().play(.failure)
        }
    }

    private func answer(_ request: PendingInput, _ option: ApprovalOption?, remember: Bool = false) async {
        await respond { try await model.approve(hostID: hostID, inputID: request.id, optionID: option?.optionId, remember: remember) }
    }

    /// Answers to the agent's questions, or nil to skip them.
    private func submit(_ request: PendingInput, _ answers: [String: Any]?) async {
        await respond {
            if let answers {
                try await model.answerQuestions(hostID: hostID, inputID: request.id, answers: answers)
            } else {
                try await model.approve(hostID: hostID, inputID: request.id, optionID: nil)
            }
        }
    }

    private func respond(_ work: () async throws -> Void) async {
        busy = true
        defer { busy = false }
        do {
            try await work()
            WKInterfaceDevice.current().play(.success)
            await load()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func change(_ setting: ThreadSetting, to value: String) async {
        guard value != setting.currentValue, let client = model.client(for: hostID) else { return }
        busy = true
        defer { busy = false }
        do {
            detail = try await client.setSetting(threadId: threadID, id: setting.id, value: value)
            WKInterfaceDevice.current().play(.click)
        } catch {
            self.error = error.localizedDescription
            WKInterfaceDevice.current().play(.failure)
        }
    }

    private func markDone() async {
        busy = true
        defer { busy = false }
        do {
            try await model.markDone(hostID: hostID, threadID: threadID)
            WKInterfaceDevice.current().play(.success)
            dismiss()
        } catch {
            self.error = error.localizedDescription
            WKInterfaceDevice.current().play(.failure)
        }
    }

    private func cancel() async {
        guard let client = model.client(for: hostID) else { return }
        busy = true
        defer { busy = false }
        detail = try? await client.cancel(threadId: threadID)
        await model.refresh(hostID)
    }

    private func close() async {
        guard let client = model.client(for: hostID) else { return }
        _ = try? await client.close(threadId: threadID)
        await model.refresh(hostID)
        dismiss()
    }
}

struct TranscriptRow: View {
    let item: TranscriptItem

    /// Agents stream text with stray blank lines (e.g. a reply that starts with
    /// "\n\n" after a tool call); trim the ends and cap runs of blank lines at one.
    private var text: String {
        item.text
            .replacingOccurrences(of: "\n([ \t]*\n)+", with: "\n\n", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var body: some View {
        switch item.kind {
        case .user:
            Text(text)
                .font(.footnote)
                .frame(maxWidth: .infinity, alignment: .trailing)
                .multilineTextAlignment(.trailing)
                .foregroundStyle(.tint)
        case .agent:
            Text(markdown(text)).font(.footnote)
        case .thought:
            Text(text).font(.caption2).italic().foregroundStyle(.secondary).lineLimit(8)
        case .tool:
            VStack(alignment: .leading, spacing: 2) {
                Label(item.title ?? "Tool", systemImage: toolIcon)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(toolColor)
                    .lineLimit(2)
                if !text.isEmpty {
                    Text(text).font(.system(.caption2, design: .monospaced)).foregroundStyle(.secondary).lineLimit(4)
                }
            }
        case .plan:
            VStack(alignment: .leading, spacing: 2) {
                Text("Plan").font(.caption2.weight(.semibold))
                Text(text).font(.caption2)
            }
        case .summary:
            Label(text, systemImage: "checklist")
                .font(.caption2)
                .foregroundStyle(Theme.signal)
        case .system, .unknown:
            Text(text).font(.caption2).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity)
                .multilineTextAlignment(.center)
        }
    }

    private var toolIcon: String {
        switch item.status {
        case "completed": "checkmark.circle"
        case "failed": "xmark.circle"
        case "cancelled": "slash.circle"
        default: "gearshape"
        }
    }

    private var toolColor: Color {
        switch item.status {
        case "completed": Theme.ok
        case "failed": Theme.halt
        default: .secondary
        }
    }

    private func markdown(_ s: String) -> AttributedString {
        (try? AttributedString(markdown: s, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
            ?? AttributedString(s)
    }
}
