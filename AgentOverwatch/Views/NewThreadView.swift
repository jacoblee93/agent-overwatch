import SwiftUI
import WatchKit

struct NewThreadView: View {
    @Environment(AppModel.self) private var model
    @Environment(Router.self) private var router

    /// From "Start thread" on a Linear issue or GitHub PR: the prompt, and where to run it.
    var seed: NewThreadSeed?

    @State private var hostID: UUID?
    @State private var agentID: String?
    @State private var directoryID: String?
    @State private var prompt = ""
    @State private var busy = false
    @State private var error: String?
    /// Classified failure from the last Start attempt (shown with fix steps).
    @State private var startProblem: HostProblem?
    /// The agent's model / effort / mode choices (nil while loading).
    @State private var settings: [ThreadSetting]?
    @State private var settingsError: String?
    /// Setting id → chosen value.
    @State private var chosen: [String: String] = [:]
    /// Run on its own branch in its own git worktree. Starts from `Overview.startsInWorktree`;
    /// only a choice you make here is remembered for the directory.
    @State private var newBranch = false
    /// Whether the seed's directory (e.g. the PR's repo) has been applied yet.
    @State private var seedDirectoryApplied = false

    private var overview: Overview? { hostID.flatMap { model.overview(for: $0) } }

    var body: some View {
        Form {
            if let overview {
                Section {
                    if let seed {
                        Label {
                            VStack(alignment: .leading, spacing: 1) {
                                Text(seed.label).font(.caption2).foregroundStyle(Theme.signal)
                                Text(seed.title).font(.caption2).lineLimit(2)
                            }
                        } icon: {
                            Image(systemName: "paperclip").foregroundStyle(Theme.signal)
                        }
                    }
                    if let seed {
                        ForEach(seed.actions) { action in
                            Button {
                                Task { await start(instruction: action.instruction, title: seed.threadTitle(action.label)) }
                            } label: {
                                Label(action.label, systemImage: action.symbol)
                                    .font(.body.weight(.semibold))
                                    .foregroundStyle(canStartAction ? Theme.onBeacon : .secondary)
                                    .frame(maxWidth: .infinity)
                            }
                            .listRowBackground(Capsule().fill(canStartAction ? Theme.beacon : Theme.panel))
                            .disabled(!canStartAction)
                        }
                    }
                    TextField(seed == nil ? "What should it do?" : "Chat about it…", text: $prompt, axis: .vertical)
                        .lineLimit(2 ... 8)
                    Button {
                        Task {
                            let typed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
                            await start(instruction: typed, title: seed?.threadTitle(typed))
                        }
                    } label: {
                        Group {
                            if busy { ProgressView() } else { Label("Start", systemImage: "paperplane.fill") }
                        }
                        .font(.body.weight(.semibold))
                        .foregroundStyle(canStart ? Theme.onBeacon : .secondary)
                        .frame(maxWidth: .infinity)
                    }
                    .listRowBackground(Capsule().fill(canStart ? Theme.beacon : Theme.panel))
                    .disabled(!canStart)
                }
                if let startProblem, let hostID, let host = model.host(hostID) {
                    Section { HostProblemView(host: host, problem: startProblem, lastUpdated: nil) }
                }
                if let error {
                    Text(error).font(.footnote).foregroundStyle(Theme.halt)
                }
                Section("Options") {
                    hostPicker
                    Picker("Agent", selection: $agentID) {
                        ForEach(overview.startableAgents) { Text($0.name).tag(Optional($0.id)) }
                    }
                    Picker("Directory", selection: $directoryID) {
                        ForEach(overview.directories) { Text($0.name).tag(Optional($0.id)) }
                    }
                    if selectedDirectoryIsGit {
                        Toggle(isOn: newBranchChoice) {
                            Label {
                                VStack(alignment: .leading, spacing: 1) {
                                    Text("New branch")
                                    if newBranch, let reason = worktreeReason {
                                        Text(reason.note).font(.caption2).foregroundStyle(.secondary)
                                    }
                                }
                            } icon: {
                                Image(systemName: "arrow.triangle.branch")
                            }
                        }
                    }
                    settingPickers
                }
            } else {
                hostPicker
                if let hostID, let host = model.host(hostID), let problem = model.states[hostID]?.problem {
                    HostProblemView(host: host, problem: problem, lastUpdated: model.states[hostID]?.lastUpdated)
                } else {
                    Text("Loading host…").foregroundStyle(.secondary)
                }
            }
        }
        .navigationTitle("New thread")
        .onAppear {
            if let h = seed?.hostID { hostID = h }
            applyDefaults()
        }
        // Every pick sticks as soon as it's made (not only when Start succeeds), so the
        // next New thread and "Ask Overwatch" start from the same choices.
        .onChange(of: hostID) { old, id in
            if let id { model.currentHostID = id }
            if old != nil { // you switched hosts: its agents and directories differ
                agentID = nil
                directoryID = nil
            }
            applyDefaults()
        }
        .onChange(of: agentID) { _, id in
            if let id { UserDefaults.standard.set(id, forKey: "lastAgent") }
        }
        .onChange(of: overview?.version) { _, _ in applyDefaults() }
        .task(id: "\(hostID?.uuidString ?? "")/\(agentID ?? "")") { await loadSettings() }
        .onChange(of: directoryID, initial: true) { _, id in
            if let id { model.currentDirectoryID = id }
            newBranch = selectedDirectory.flatMap { dir in overview?.startsInWorktree(dir, seeded: seed != nil) } ?? false
        }
    }

    private var selectedDirectory: NamedRef? {
        overview?.directories.first { $0.id == directoryID }
    }

    private var selectedDirectoryIsGit: Bool { selectedDirectory?.git == true }

    /// Why New branch defaulted to on here, if it wasn't just your last choice.
    private var worktreeReason: WorktreeReason? {
        selectedDirectory.flatMap { overview?.worktreeReason(for: $0, seeded: seed != nil) }
    }

    /// The toggle: flipping it remembers your choice for the directory, except where it defaulted
    /// on for a reason (issue or PR work, a busy checkout), which says nothing about next time.
    private var newBranchChoice: Binding<Bool> {
        Binding(
            get: { newBranch },
            set: { on in
                newBranch = on
                if let directoryID, worktreeReason == nil {
                    UserDefaults.standard.set(on, forKey: Overview.worktreeKey(directoryID))
                }
            })
    }

    private var canStart: Bool {
        canStartAction && !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var canStartAction: Bool {
        !busy && agentID != nil && directoryID != nil
    }

    @ViewBuilder private var hostPicker: some View {
        if model.hosts.count > 1 {
            Picker("Host", selection: $hostID) {
                ForEach(model.hosts) { Text($0.name).tag(Optional($0.id)) }
            }
        }
    }

    @ViewBuilder private var settingPickers: some View {
        if let settings {
            ForEach(settings) { setting in
                Picker(setting.label, selection: Binding(
                    get: { chosen[setting.id] ?? setting.currentValue },
                    set: {
                        chosen[setting.id] = $0
                        if let agentID { UserDefaults.standard.set(chosen, forKey: savedKey(agentID)) }
                    }
                )) {
                    ForEach(setting.options) { Text($0.name).tag($0.value) }
                }
            }
        } else if let settingsError {
            Text(settingsError).font(.footnote).foregroundStyle(.secondary)
        } else if agentID != nil {
            HStack {
                ProgressView().frame(width: 20)
                Text("Loading models…").font(.footnote).foregroundStyle(.secondary)
            }
        }
    }

    private func savedKey(_ agentID: String) -> String { "settings.\(agentID)" }

    private func loadSettings() async {
        settings = nil
        settingsError = nil
        chosen = [:]
        guard let hostID, let agentID, let client = model.client(for: hostID) else { return }
        do {
            let loaded = try await client.agentSettings(agentId: agentID)
            // Start from the picks used last time with this agent, where they're still offered.
            let saved = UserDefaults.standard.dictionary(forKey: savedKey(agentID)) as? [String: String] ?? [:]
            for s in loaded {
                if let v = saved[s.id], s.options.contains(where: { $0.value == v }) { chosen[s.id] = v }
            }
            settings = loaded
        } catch is CancellationError {
        } catch {
            model.dropConnectionIfDead(error, hostID: hostID)
            settingsError = "Couldn't load models: \(error.localizedDescription)"
        }
    }

    /// Only what differs from the agent's defaults.
    private var changedSettings: [String: String] {
        var out: [String: String] = [:]
        for s in settings ?? [] {
            if let v = chosen[s.id], v != s.currentValue { out[s.id] = v }
        }
        return out
    }

    private func applyDefaults() {
        if hostID == nil {
            hostID = model.hosts.first { $0.id == model.currentHostID }?.id ?? model.hosts.first?.id
        }
        guard let overview else { return }
        if agentID == nil || !overview.startableAgents.contains(where: { $0.id == agentID }) {
            agentID = UserDefaults.standard.string(forKey: "lastAgent").flatMap { id in
                overview.startableAgents.first { $0.id == id }?.id
            } ?? overview.startableAgents.first?.id
        }
        if directoryID == nil || !overview.directories.contains(where: { $0.id == directoryID }) {
            directoryID = overview.directories.first { $0.id == model.currentDirectoryID }?.id ?? overview.directories.first?.id
        }
        if !seedDirectoryApplied, let dir = seed?.directoryID, overview.directories.contains(where: { $0.id == dir }) {
            directoryID = dir
            seedDirectoryApplied = true
        }
    }

    private func start(instruction: String, title: String?) async {
        guard let hostID, let agentID, let directoryID, let client = model.client(for: hostID) else { return }
        busy = true
        error = nil
        startProblem = nil
        defer { busy = false }
        do {
            let worktree = selectedDirectoryIsGit && newBranch
            let thread = try await client.startThread(
                agentId: agentID, directoryId: directoryID, prompt: seed?.prompt(instruction: instruction) ?? instruction, title: title,
                branch: worktree ? seed?.branch : nil, settings: changedSettings, worktree: worktree)
            UserDefaults.standard.set(chosen, forKey: savedKey(agentID))
            UserDefaults.standard.set(agentID, forKey: "lastAgent")
            model.setProject(hostID: hostID, directoryID: directoryID)
            WKInterfaceDevice.current().play(.start)
            await model.refresh(hostID)
            router.open(.thread(hostID: hostID, threadID: thread.id))
        } catch {
            // Bridge-side validation errors (e.g. "prompt is required") read fine as-is;
            // connection/auth failures get the same fix-it card as the home screen.
            if let problem = model.problem(for: error, hostID: hostID) {
                if case let .other(message) = problem { self.error = message } else { startProblem = problem }
            } else if model.host(hostID) != nil {
                return // only cancelled (the screen went away)
            } else {
                self.error = error.localizedDescription
            }
            WKInterfaceDevice.current().play(.failure)
        }
    }
}
