import Foundation

// Mirrors the bridge's JSON API (bridge/src/server.ts).

struct NamedRef: Codable, Hashable, Identifiable {
    let id: String
    let name: String
    /// Directories: whether it's in a git repo (so a thread can get its own branch).
    var git: Bool? = nil
    /// Agents: what kind of agent it is.
    var kind: AgentKind? = nil
}

struct HostInfo: Codable, Hashable {
    let name: String
}

enum ThreadStatus: String, Codable {
    case starting, working
    case needsInput = "needs_input"
    case awaitingReply = "awaiting_reply"
    case disconnected, error, done
    /// Started outside the bridge, and only read so far: it becomes one of your threads when you reply.
    case opened
    case closed, unknown

    init(from decoder: Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = ThreadStatus(rawValue: raw) ?? .unknown
    }

    var label: String {
        switch self {
        case .starting: "Starting"
        case .working: "Working"
        case .needsInput: "Needs approval"
        case .awaitingReply: "Your turn"
        case .disconnected: "Interrupted"
        case .error: "Error"
        case .done: "Done"
        case .opened: "From elsewhere"
        case .closed: "Closed"
        case .unknown: "Unknown"
        }
    }

    var symbol: String {
        switch self {
        case .starting, .working: "ellipsis.circle"
        case .needsInput: "exclamationmark.shield.fill"
        case .awaitingReply: "bubble.left.fill"
        case .disconnected: "bolt.horizontal.circle"
        case .error: "xmark.octagon.fill"
        case .done: "checkmark.circle"
        case .opened: "arrow.down.left.circle"
        case .closed, .unknown: "circle"
        }
    }

    var isBusy: Bool { self == .starting || self == .working || self == .needsInput }

    /// Threads you can still resolve with "Mark done".
    var canMarkDone: Bool { ![.done, .opened, .closed, .starting, .unknown].contains(self) }
}

/// What kind of agent runs a thread (from the bridge, by its command); shown as an icon.
enum AgentKind: String, Codable {
    case claude, deepagents, codex, gemini, mock, other

    init(from decoder: Decoder) throws {
        self = AgentKind(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .other
    }

    var symbol: String {
        switch self {
        case .claude: "asterisk"
        case .deepagents: "point.3.connected.trianglepath.dotted"
        case .codex: "chevron.left.forwardslash.chevron.right"
        case .gemini: "sparkle"
        case .mock: "theatermasks"
        case .other: "cpu"
        }
    }
}

struct ThreadSummary: Codable, Hashable, Identifiable {
    let id: String
    let title: String
    let agentId: String
    let agentName: String
    let agentKind: AgentKind
    let directoryName: String
    let status: ThreadStatus
    let updatedAt: Double
    let preview: String
    /// What it's waiting on you for, if anything.
    let pendingInput: PendingRef?
    let error: String?
    /// What the last turn did, e.g. "Edited 2 files (+12 −3) · ran 3 commands".
    let turnSummary: String?
    /// The thread's own branch, when it runs in a worktree.
    let branch: String?
    /// PRs and issues it's about or produced.
    let links: [ThreadLink]?

    var updatedDate: Date { Date(timeIntervalSince1970: updatedAt / 1000) }
    var statusLabel: String { status == .needsInput && pendingInput?.kind == .question ? "Has a question" : status.label }
}

/// A thread an agent has that wasn't started through the bridge: from Robin's own app, Claude Code
/// in a terminal, an editor…
struct OutsideThread: Codable, Hashable, Identifiable {
    let sessionId: String
    let agentId: String
    let agentName: String
    let agentKind: AgentKind
    let title: String
    let directoryName: String
    let updatedAt: Double

    var id: String { "\(agentId)/\(sessionId)" }
    var updatedDate: Date { Date(timeIntervalSince1970: updatedAt / 1000) }
}

struct OutsideThreads: Codable {
    let sessions: [OutsideThread]
}

/// The agents whose threads from elsewhere you've asked to see. One by one, since listing them
/// starts the agent on the host.
struct OutsideAgents: Equatable {
    private static let key = "outsideAgents"
    private var ids = Set(UserDefaults.standard.stringArray(forKey: Self.key) ?? [])

    private static func id(_ hostID: UUID, _ agentID: String) -> String { "\(hostID)/\(agentID)" }

    subscript(hostID: UUID, agentID: String) -> Bool {
        get { ids.contains(Self.id(hostID, agentID)) }
        set {
            if newValue { ids.insert(Self.id(hostID, agentID)) } else { ids.remove(Self.id(hostID, agentID)) }
            UserDefaults.standard.set(ids.sorted(), forKey: Self.key)
        }
    }
}

/// A thread's pending approval or question, by id.
struct PendingRef: Codable, Hashable {
    let id: String
    let kind: PendingKind
}

enum PendingKind: String, Codable {
    case approval, question
}

struct ApprovalOption: Codable, Hashable, Identifiable {
    let optionId: String
    let name: String
    let kind: String
    var id: String { optionId }
    var isAllow: Bool { kind.hasPrefix("allow") }
}

/// What an agent is waiting on you for: a tool approval, or a question.
struct PendingInput: Codable, Hashable, Identifiable {
    let id: String
    let kind: PendingKind
    let threadId: String
    let threadTitle: String
    let agentName: String
    let agentKind: AgentKind
    let title: String
    let toolKind: String?
    let detail: String?
    let options: [ApprovalOption]
    /// Set when the agent is asking you something (e.g. Claude's AskUserQuestion) rather than asking to run a tool.
    let questions: [AgentQuestion]?
    /// The exact command "Always allow" would add to the bridge's approval rules.
    let alwaysAllowCommand: String?
    let createdAt: Double

    var createdDate: Date { Date(timeIntervalSince1970: createdAt / 1000) }
    var isQuestion: Bool { kind == .question }
    var allowOnce: ApprovalOption? { options.first { $0.kind == "allow_once" } ?? options.first { $0.isAllow } }
    var rejectOnce: ApprovalOption? { options.first { $0.kind == "reject_once" } ?? options.first { !$0.isAllow } }
}

/// One question from the agent: pick an option (or several), or type an answer.
struct AgentQuestion: Codable, Hashable, Identifiable {
    struct Option: Codable, Hashable, Identifiable {
        let value: String
        let label: String
        let description: String?
        var id: String { value }
    }
    let id: String
    let header: String?
    let text: String
    let options: [Option]
    let multiSelect: Bool
    /// The field that takes a typed answer ("Other"), if any.
    let textField: String?

    /// What to send the bridge: `[questionId: value]` (or `[values]` for pick-any, in the options'
    /// order) and `[textField: text]` for typed answers. Blank answers are left out.
    static func answers(_ questions: [AgentQuestion], picks: [String: Set<String>], typed: [String: String]) -> [String: Any] {
        var out: [String: Any] = [:]
        for q in questions {
            let chosen = q.options.map(\.value).filter { picks[q.id, default: []].contains($0) }
            if !chosen.isEmpty { out[q.id] = q.multiSelect ? chosen : chosen[0] }
            if let field = q.textField {
                let text = typed[field, default: ""].trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty { out[field] = text }
            }
        }
        return out
    }
}

struct TranscriptItem: Codable, Hashable, Identifiable {
    enum Kind: String, Codable { case user, agent, thought, tool, plan, system, summary, unknown
        init(from decoder: Decoder) throws {
            let raw = try decoder.singleValueContainer().decode(String.self)
            self = Kind(rawValue: raw) ?? .unknown
        }
    }
    let id: String
    let kind: Kind
    let text: String
    let title: String?
    let status: String?
    let toolKind: String?
    let at: Double
}

struct ThreadDetail: Codable, Hashable {
    let id: String
    let title: String
    let agentName: String
    let directoryName: String
    /// The thread's own branch, when it runs in a worktree.
    let branch: String?
    let status: ThreadStatus
    let updatedAt: Double
    let error: String?
    let stopReason: String?
    let pendingInput: PendingInput?
    let canReply: Bool
    /// Model / effort / mode, if the agent exposes them.
    let settings: [ThreadSetting]
    var transcript: [TranscriptItem]
    /// PRs and issues this thread is about or produced.
    var links: [ThreadLink] = []
    /// Linked PRs with their latest CI / review status.
    var pullRequests: [PullRequest] = []

    enum CodingKeys: String, CodingKey {
        case id, title, agentName, directoryName, branch, status, updatedAt, error, stopReason,
             pendingInput, canReply, settings, transcript, links, pullRequests
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        agentName = try c.decode(String.self, forKey: .agentName)
        directoryName = try c.decode(String.self, forKey: .directoryName)
        branch = try c.decodeIfPresent(String.self, forKey: .branch)
        status = try c.decode(ThreadStatus.self, forKey: .status)
        updatedAt = try c.decode(Double.self, forKey: .updatedAt)
        error = try c.decodeIfPresent(String.self, forKey: .error)
        stopReason = try c.decodeIfPresent(String.self, forKey: .stopReason)
        pendingInput = try c.decodeIfPresent(PendingInput.self, forKey: .pendingInput)
        canReply = try c.decode(Bool.self, forKey: .canReply)
        settings = try c.decodeIfPresent([ThreadSetting].self, forKey: .settings) ?? []
        transcript = try c.decode([TranscriptItem].self, forKey: .transcript)
        links = try c.decodeIfPresent([ThreadLink].self, forKey: .links) ?? []
        pullRequests = try c.decodeIfPresent([PullRequest].self, forKey: .pullRequests) ?? []
    }

    /// Settings can only change while the agent process is attached.
    /// A stopped agent (done, disconnected) is resumed by the bridge to apply the change.
    var canChangeSettings: Bool { status != .closed }
}

/// One of the agent's session settings (ACP config option) that the watch shows:
/// the model, the reasoning effort, or the mode.
struct ThreadSetting: Codable, Hashable, Identifiable {
    struct Option: Codable, Hashable, Identifiable {
        let value: String
        let name: String
        var id: String { value }
    }

    let id: String
    let name: String
    /// "model", "thought_level" or "mode".
    let category: String
    let currentValue: String
    let options: [Option]

    var label: String {
        switch category {
        case "model": "Model"
        case "thought_level": "Effort"
        case "mode": "Mode"
        default: name
        }
    }

    func optionName(_ value: String) -> String { options.first { $0.value == value }?.name ?? value }
}

struct AgentSettings: Codable {
    let settings: [ThreadSetting]
}

extension Overview {
    /// Agents you can start threads with. The bridge's built-in mock agent is for trying
    /// things out, so real watches only offer it when a host has nothing else (for example
    /// for App Review, after `overwatch agents remove claude-code`).
    var startableAgents: [NamedRef] {
        #if targetEnvironment(simulator)
        agents
        #else
        let real = agents.filter { $0.kind != .mock }
        return real.isEmpty ? agents : real
        #endif
    }

    /// Whether an agent is working right now in this directory's own checkout (not in a worktree),
    /// where a second agent would be editing the same files.
    func hasBusyAgent(in directory: NamedRef) -> Bool {
        threads.contains { $0.status.isBusy && $0.branch == nil && $0.directoryName == directory.name }
    }

    /// Whether a new thread here gets its own git worktree (and branch). Auto: yes for Linear and
    /// PR work (it ends in a branch anyway) and while another agent is busy in the same checkout.
    func startsInWorktree(_ directory: NamedRef, mode: WorktreeMode, seeded: Bool) -> Bool {
        guard directory.git == true else { return false }
        switch mode {
        case .yes: return true
        case .no: return false
        case .auto: return seeded || hasBusyAgent(in: directory)
        }
    }
}

/// The New thread "Use Worktree" choice, remembered per directory.
enum WorktreeMode: String, CaseIterable, Identifiable {
    case auto, yes, no

    var id: String { rawValue }
    var label: String {
        switch self {
        case .auto: "Auto"
        case .yes: "Yes"
        case .no: "No"
        }
    }

    private static func key(_ directoryID: String) -> String { "worktreeMode.\(directoryID)" }

    static func saved(for directoryID: String) -> WorktreeMode {
        UserDefaults.standard.string(forKey: key(directoryID)).flatMap(WorktreeMode.init) ?? .auto
    }

    func save(for directoryID: String) {
        UserDefaults.standard.set(rawValue, forKey: Self.key(directoryID))
    }
}

struct Overview: Codable, Hashable {
    let version: Int
    let host: HostInfo
    let agents: [NamedRef]
    let directories: [NamedRef]
    let threads: [ThreadSummary]
    let pending: [PendingInput]
    /// Which integrations the host is logged in to.
    var integrations: Integrations?
    /// Set when the host sends push through the AgentOverwatch relay (no APNs key of its own).
    var relay: RelayInfo?
    /// This watch's device id on the bridge (paired hosts).
    var deviceId: String?
}

struct RelayInfo: Codable, Hashable {
    let url: String
    let bridgeId: String
}

struct Integrations: Codable, Hashable {
    let linear: Bool
    let github: Bool
}

/// A GitHub PR or Linear issue a thread is about or produced.
struct ThreadLink: Codable, Hashable, Identifiable {
    let kind: String // "github_pr" | "linear_issue"
    let id: String // "owner/repo#123" | "ENG-123"
    let url: String
}

struct LinearIssue: Codable, Hashable, Identifiable {
    let id: String
    let identifier: String
    let title: String
    let description: String
    let url: String
    let state: String
    let team: String
    let priority: Int
    let updatedAt: String
    /// Linear's suggested git branch, e.g. "jacob/eng-123-fix-login" (may be empty).
    var branchName: String = ""

    enum CodingKeys: String, CodingKey { case id, identifier, title, description, url, state, team, priority, updatedAt, branchName }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        identifier = try c.decode(String.self, forKey: .identifier)
        title = try c.decode(String.self, forKey: .title)
        description = try c.decode(String.self, forKey: .description)
        url = try c.decode(String.self, forKey: .url)
        state = try c.decode(String.self, forKey: .state)
        team = try c.decode(String.self, forKey: .team)
        priority = try c.decode(Int.self, forKey: .priority)
        updatedAt = try c.decode(String.self, forKey: .updatedAt)
        branchName = try c.decodeIfPresent(String.self, forKey: .branchName) ?? ""
    }
}

struct PullRequest: Codable, Hashable, Identifiable {
    let id: String // "owner/repo#123"
    let owner: String
    let repo: String
    let number: Int
    let title: String
    let body: String
    let url: String
    let draft: Bool
    let updatedAt: String
    let branch: String
    let baseBranch: String
    let additions: Int
    let deletions: Int
    let changedFiles: Int
    let ci: String?
    let review: String?
    let conflicts: Bool
    let unresolvedThreads: Int
    let directoryId: String?
    let threadIds: [String]?
}

struct CheckRun: Codable, Hashable, Identifiable {
    let name: String
    let state: String
    var id: String { "\(name)|\(state)" }
}

struct PullRequestComment: Codable, Hashable, Identifiable {
    let id: String
    let kind: String // comment | review | inline
    let author: String
    let body: String
    let createdAt: String
    let state: String?
    let path: String?
    let line: Int?
}

struct PullRequestDetail: Codable, Hashable {
    let checks: [CheckRun]
    let comments: [PullRequestComment]
    let threadIds: [String]
}

/// A thread started from a Linear issue or GitHub PR: pick an action (or say what to do),
/// and a short reference to the issue/PR rides along; the agent looks up the rest itself.
struct NewThreadSeed: Hashable {
    /// One-tap starts, e.g. Continue / Review / Babysit for a PR.
    struct Action: Hashable, Identifiable {
        let label: String
        let symbol: String
        let instruction: String
        var id: String { label }
    }

    /// Shown on New thread, e.g. "PR #70788".
    let label: String
    let title: String
    /// What the agent gets after the instruction: which PR/issue, and where to find more.
    let context: String
    let actions: [Action]
    /// A branch to put the work on when the thread gets a worktree (Linear's suggested branch).
    var branch: String?
    var directoryID: String?
    var hostID: UUID?

    /// "PR #42 · Review", "PR #42 · add dark mode".
    func threadTitle(_ what: String) -> String { "\(label) · \(what)" }

    func prompt(instruction: String) -> String { instruction + "\n\n" + context }
}

/// A bridge the watch talks to: your Mac, a sandbox, a devbox, a cloud VM…
struct Host: Codable, Hashable, Identifiable {
    enum Auth: String, Codable {
        /// Bearer token only, over plain HTTPS (e.g. `tailscale serve`) or localhost.
        case token
        /// Paired: client certificate (mutual TLS) + per-device token, bridge CA pinned.
        case mtls
    }

    let id: UUID
    var name: String
    var baseURL: URL
    var auth: Auth
    /// DER of the bridge's private CA (mTLS hosts). Public data, pinned for server trust.
    var caCertificate: Data?
    /// This watch's device id on the bridge (mTLS hosts), so a re-pair can revoke the certificate it replaces.
    var deviceID: String?

    init(id: UUID, name: String, baseURL: URL, auth: Auth = .token, caCertificate: Data? = nil, deviceID: String? = nil) {
        self.id = id
        self.name = name
        self.baseURL = baseURL
        self.auth = auth
        self.caCertificate = caCertificate
        self.deviceID = deviceID
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(UUID.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        baseURL = try c.decode(URL.self, forKey: .baseURL)
        auth = try c.decodeIfPresent(Auth.self, forKey: .auth) ?? .token
        caCertificate = try c.decodeIfPresent(Data.self, forKey: .caCertificate)
    }
}

/// Something in the inbox that is waiting on you.
enum InboxItem: Identifiable, Hashable {
    case input(hostID: UUID, PendingInput)
    case reply(hostID: UUID, ThreadSummary)
    case failed(hostID: UUID, ThreadSummary)

    var id: String {
        switch self {
        case let .input(h, p): "p-\(h)-\(p.id)"
        case let .reply(h, t): "r-\(h)-\(t.id)"
        case let .failed(h, t): "e-\(h)-\(t.id)"
        }
    }

    var sortDate: Double {
        switch self {
        case let .input(_, p): p.createdAt
        case let .reply(_, t), let .failed(_, t): t.updatedAt
        }
    }
}

/// Navigation destinations.
enum Route: Hashable {
    case thread(hostID: UUID, threadID: String)
    case input(hostID: UUID, PendingInput)
    case outsideThread(hostID: UUID, OutsideThread)
    case threads
    case newThread
    case newThreadSeeded(NewThreadSeed)
    case linear
    case linearIssue(hostID: UUID, LinearIssue)
    case github
    case pullRequest(hostID: UUID, PullRequest)
    case hosts
    /// Pick the project (host + directory) for home, New thread and Pull requests.
    case project
    case addHost
    /// Pair an existing host again (same address), e.g. after its certificate stopped working.
    case repairHost(UUID)
}
