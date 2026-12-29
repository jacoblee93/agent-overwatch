import Foundation
import Observation
import WatchKit
import WidgetKit

struct HostState: Hashable {
    var overview: Overview?
    var error: String?
    var problem: HostProblem?
    var lastUpdated: Date?
    /// The last request dropped and we're retrying: keep showing `overview`, with a quiet note.
    var reconnecting = false
}

/// The app's state: paired hosts, what each last reported, and the actions on them.
/// Pairing lives in AppModel+Pairing, connections in BridgeConnections, push in PushRegistrar,
/// and the inbox logic in Inbox.
@Observable
@MainActor
final class AppModel {
    static let shared = AppModel()

    var hosts: [Host]
    var states: [UUID: HostState] = [:]
    var isActive = false

    /// The project you're in: New thread starts here, and Pull requests shows its repo.
    /// Shared with New thread's sticky picks (and "Ask Overwatch").
    var currentHostID: UUID? = UserDefaults.standard.string(forKey: "lastHost").flatMap { UUID(uuidString: $0) } {
        didSet { UserDefaults.standard.set(currentHostID?.uuidString, forKey: "lastHost") }
    }
    var currentDirectoryID: String? = UserDefaults.standard.string(forKey: "lastDirectory") {
        didSet { UserDefaults.standard.set(currentDirectoryID, forKey: "lastDirectory") }
    }

    /// Progress of a pairing the iPhone app handed over (see AppModel+Pairing).
    var phonePairing: PhonePairing?
    @ObservationIgnored var lastPhoneCode: String?
    @ObservationIgnored var lastPhoneCodePaired = false

    @ObservationIgnored let connections = BridgeConnections()
    @ObservationIgnored let push = PushRegistrar()
    @ObservationIgnored var pollTasks: [UUID: Task<Void, Never>] = [:]
    @ObservationIgnored private var arrivals = ArrivalTracker()
    @ObservationIgnored private var primed = Set<UUID>()
    @ObservationIgnored private var publishedAgents: [AgentRing.Agent]?
    /// Network failures in a row per host. On a flaky link (cellular, a weak hotspot) a single
    /// request often drops, so "can't reach the bridge" waits for a few in a row.
    @ObservationIgnored private var networkFailures: [UUID: Int] = [:]
    private static let failuresBeforeShowing = 3
    /// One-shot refreshes retry network drops this many times, backing off 1, 2, 4, 8 s, within a
    /// time budget (shorter in the background, where watchOS gives the app little time).
    private static let refreshAttempts = 5
    private static let refreshBudget: TimeInterval = 30
    private static let backgroundRefreshBudget: TimeInterval = 15

    private init() {
        hosts = HostStore.loadHosts()
        // Show what we last knew right away (and while a host is unreachable), marked with its age.
        for host in hosts {
            if let saved = HostStore.loadOverview(for: host.id) {
                states[host.id] = HostState(overview: saved.overview, lastUpdated: saved.at)
            }
        }
        #if DEBUG && targetEnvironment(simulator)
        seedDevHostIfNeeded()
        #endif
    }

    // MARK: Derived state

    var inbox: [InboxItem] {
        Inbox.items(hosts.compactMap { host in states[host.id]?.overview.map { (host.id, $0) } })
    }

    var allThreads: [(host: Host, thread: ThreadSummary)] {
        hosts.flatMap { host in (states[host.id]?.overview?.threads ?? []).map { (host, $0) } }
            .sorted { $0.thread.updatedAt > $1.thread.updatedAt }
    }

    /// Hosts we're quietly retrying (their last data still shows), for the "Reconnecting…" note.
    var reconnectingHosts: [Host] {
        hosts.filter { states[$0.id]?.reconnecting == true && states[$0.id]?.problem == nil }
    }

    /// Hosts that currently have a problem, for the warning banners.
    var hostProblems: [(host: Host, problem: HostProblem, lastUpdated: Date?)] {
        hosts.compactMap { host in
            guard let state = states[host.id], let problem = state.problem else { return nil }
            return (host, problem, state.lastUpdated)
        }
    }

    /// Active agents across hosts, as the agent ring and the complication show them.
    var agentSnapshot: AgentSnapshot {
        AgentSnapshot(agents: allThreads.compactMap { AgentRing.Agent($0.thread) }, updatedAt: .now)
    }

    /// The current project, falling back to the first host and its first directory.
    var currentProject: (host: Host, directory: NamedRef)? {
        guard let host = hosts.first(where: { $0.id == currentHostID }) ?? hosts.first,
              let dirs = overview(for: host.id)?.directories,
              let dir = dirs.first(where: { $0.id == currentDirectoryID }) ?? dirs.first else { return nil }
        return (host, dir)
    }

    func setProject(hostID: UUID, directoryID: String) {
        currentHostID = hostID
        currentDirectoryID = directoryID
    }

    func host(_ id: UUID) -> Host? { hosts.first { $0.id == id } }

    func overview(for hostID: UUID) -> Overview? { states[hostID]?.overview }

    func client(for hostID: UUID) -> BridgeClient? {
        host(hostID).flatMap { connections.client(for: $0) }
    }

    func dropConnectionIfDead(_ error: Error, hostID: UUID) {
        connections.dropIfDead(error, hostID: hostID)
    }

    /// What's wrong with a host, judging by an error from one of its requests. Nil when the
    /// request was only cancelled, which says nothing about the host.
    func problem(for error: Error, hostID: UUID) -> HostProblem? {
        guard let host = host(hostID) else { return nil }
        return HostProblem.classify(error, auth: host.auth, rejection: connections.rejection(for: hostID))
    }

    /// Hand the agent states to the complication, and the hosts' status to the iPhone app, when they change.
    func publishAgentSnapshot() {
        sharePairedMacs()
        let snapshot = agentSnapshot
        guard snapshot.agents != publishedAgents else { return }
        publishedAgents = snapshot.agents
        snapshot.save()
        WidgetCenter.shared.reloadTimelines(ofKind: AgentSnapshot.widgetKind)
    }

    /// The Macs this watch is paired with and how they're doing, for the iPhone app.
    func sharePairedMacs() {
        PhoneLink.shared.share(hosts.map { Inbox.pairedMac($0, state: states[$0.id]) })
    }

    // MARK: Push

    /// From the app delegate once watchOS hands us an APNs device token.
    func didRegisterForPush(deviceToken: Data) {
        push.setToken(deviceToken)
        Task { for host in hosts { await registerPush(with: host) } }
    }

    func registerPush(with host: Host) async {
        guard let client = client(for: host.id) else { return }
        await push.register(with: host, client: client, relay: overview(for: host.id)?.relay)
    }

    // MARK: Polling

    func setActive(_ active: Bool) {
        isActive = active
        if active {
            hosts.forEach(startPolling)
        } else {
            pollTasks.values.forEach { $0.cancel() }
            pollTasks.removeAll()
            scheduleBackgroundRefresh()
        }
    }

    /// Keep one long-poll open to the host: the bridge answers as soon as anything changes.
    func startPolling(_ host: Host) {
        guard pollTasks[host.id] == nil else { return }
        pollTasks[host.id] = Task { [weak self] in
            var since: Int?
            var backoff: UInt64 = 2
            while !Task.isCancelled {
                guard let self else { return }
                guard let client = self.client(for: host.id) else { return self.recordMissingCredentials(host.id) }
                do {
                    let ov = try await client.overview(since: since, wait: since == nil ? 0 : 20)
                    self.apply(ov, hostID: host.id, notify: false)
                    since = ov.version
                    backoff = 2
                } catch is CancellationError {
                    return
                } catch let error as URLError where error.code == .cancelled && Task.isCancelled {
                    return // we stopped polling (a rejected server certificate also shows up as .cancelled)
                } catch {
                    self.record(error, for: host.id)
                    try? await Task.sleep(nanoseconds: backoff * 1_000_000_000)
                    backoff = min(backoff * 2, 30)
                    since = nil
                }
            }
        }
    }

    /// One-shot refresh of every host (the refresh button, after actions, background refresh).
    func refreshAll(notify: Bool = false) async {
        await withTaskGroup(of: Void.self) { group in
            for host in hosts {
                group.addTask { await self.refresh(host.id, notify: notify) }
            }
        }
    }

    func refresh(_ hostID: UUID, notify: Bool = false) async {
        let started = Date.now
        let budget = isActive ? Self.refreshBudget : Self.backgroundRefreshBudget
        var delay: TimeInterval = 1
        for attempt in 1 ... Self.refreshAttempts {
            // A fresh client each time: a failed attempt drops a dead connection.
            guard let client = client(for: hostID) else { return recordMissingCredentials(hostID) }
            do {
                return apply(try await client.overview(), hostID: hostID, notify: notify)
            } catch {
                // Network drops get a few more tries: the first requests after the watch has been idle
                // often fail while its network wakes up. Within the budget, since timeouts are slow.
                let elapsed = Date.now.timeIntervalSince(started)
                if Self.isNetworkFlake(error) && attempt < Self.refreshAttempts && elapsed + delay < budget && !Task.isCancelled {
                    dropConnectionIfDead(error, hostID: hostID)
                    markReconnecting(hostID)
                    try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
                    delay = min(delay * 2, 8)
                    continue
                }
                // Cancelled (the view or background task that asked went away): nothing to show.
                if Task.isCancelled { return }
                return record(error, for: hostID, showNow: true)
            }
        }
    }

    /// Show "Reconnecting…" over the last good data, if there is any and no problem is showing.
    private func markReconnecting(_ hostID: UUID) {
        guard var state = states[hostID], state.overview != nil, state.problem == nil, !state.reconnecting else { return }
        state.reconnecting = true
        states[hostID] = state
    }

    /// The network dropped or stalled (worth retrying), as opposed to a real answer like "revoked".
    private static func isNetworkFlake(_ error: Error) -> Bool {
        guard let e = error as? URLError else { return false }
        return [.timedOut, .networkConnectionLost, .cannotConnectToHost, .secureConnectionFailed, .cannotFindHost, .dnsLookupFailed, .badServerResponse].contains(e.code)
    }

    /// The host is saved but its token or client certificate can't be read from the Keychain.
    private func recordMissingCredentials(_ hostID: UUID) {
        guard host(hostID) != nil else { return }
        var state = states[hostID, default: HostState()]
        state.problem = .missingCredentials
        states[hostID] = state
    }

    private func record(_ error: Error, for hostID: UUID, showNow: Bool = false) {
        guard host(hostID) != nil else { return }
        dropConnectionIfDead(error, hostID: hostID)
        guard let problem = problem(for: error, hostID: hostID) else { return }
        if Self.isNetworkFlake(error) {
            let failures = networkFailures[hostID, default: 0] + 1
            networkFailures[hostID] = failures
            // Keep showing the last good data quietly until it's clearly not a blip.
            if !showNow && failures < Self.failuresBeforeShowing { return markReconnecting(hostID) }
        }
        var state = states[hostID, default: HostState()]
        state.error = error.localizedDescription
        state.problem = problem
        state.reconnecting = false
        states[hostID] = state
        sharePairedMacs()
    }

    private func apply(_ ov: Overview, hostID: UUID, notify: Bool) {
        let firstLoad = primed.insert(hostID).inserted
        // Register for push once we know whether this host uses the relay (it's in the overview).
        if firstLoad, let host = host(hostID), ov.relay != nil {
            Task { await registerPush(with: host) }
        }
        networkFailures[hostID] = 0
        // Hosts paired before the watch kept its device id learn it here.
        if let deviceId = ov.deviceId, let i = hosts.firstIndex(where: { $0.id == hostID }), hosts[i].deviceID != deviceId {
            hosts[i].deviceID = deviceId
            HostStore.saveHosts(hosts)
        }
        if states[hostID]?.overview?.version != ov.version || firstLoad {
            HostStore.saveOverview(ov, at: .now, for: hostID)
        }
        states[hostID] = HostState(overview: ov, error: nil, problem: nil, lastUpdated: .now)
        publishAgentSnapshot()
        guard let host = host(hostID) else { return }

        let new = arrivals.arrivals(in: ov)
        // Don't buzz for everything that was already pending when the app launched…
        if firstLoad && isActive { return }
        if new.inputs.isEmpty && new.replies.isEmpty { return }
        if isActive && !notify {
            WKInterfaceDevice.current().play(new.inputs.isEmpty ? .directionUp : .notification)
        } else {
            // …but do surface them as notifications when we're in the background,
            // unless this host already pushes them.
            guard !push.pushes(hostID) else { return }
            new.inputs.forEach { Notifier.postInput($0, host: host) }
            new.replies.forEach { Notifier.postReply($0, host: host) }
        }
    }

    // MARK: Actions

    func approve(hostID: UUID, inputID: String, optionID: String?, remember: Bool = false) async throws {
        guard let client = client(for: hostID) else { throw BridgeError.notConfigured }
        try await client.approve(inputId: inputID, optionId: optionID, remember: remember)
        await refresh(hostID)
    }

    func answerQuestions(hostID: UUID, inputID: String, answers: [String: Any]) async throws {
        guard let client = client(for: hostID) else { throw BridgeError.notConfigured }
        try await client.answerQuestions(inputId: inputID, answers: answers)
        await refresh(hostID)
    }

    func reply(hostID: UUID, threadID: String, text: String) async throws {
        guard let client = client(for: hostID) else { throw BridgeError.notConfigured }
        try await client.sendPrompt(threadId: threadID, text: text)
        await refresh(hostID)
    }

    func markDone(hostID: UUID, threadID: String) async throws {
        guard let client = client(for: hostID) else { throw BridgeError.notConfigured }
        try await client.markDone(threadId: threadID)
        await refresh(hostID)
    }

    /// "Ask Overwatch": start a thread with whatever New thread last used.
    func startThreadWithDefaults(prompt: String) async throws -> ThreadSummary {
        let defaults = UserDefaults.standard
        guard let host = hosts.first(where: { $0.id == currentHostID }) ?? hosts.first,
              let client = client(for: host.id) else { throw AskOverwatchError.noHost }
        let overview = try await client.overview()
        guard let agent = overview.startableAgents.first(where: { $0.id == defaults.string(forKey: "lastAgent") }) ?? overview.startableAgents.first
        else { throw AskOverwatchError.noAgent }
        guard let directory = overview.directories.first(where: { $0.id == currentDirectoryID }) ?? overview.directories.first
        else { throw AskOverwatchError.noDirectory }
        // Saved model/effort/mode picks; the bridge skips any the agent no longer offers.
        let settings = defaults.dictionary(forKey: "settings.\(agent.id)") as? [String: String] ?? [:]
        let worktree = overview.startsInWorktree(directory, mode: .saved(for: directory.id), seeded: false)
        // Fresh client: a failed request elsewhere may have replaced this host's connection meanwhile.
        guard let client = self.client(for: host.id) else { throw AskOverwatchError.noHost }
        let thread = try await client.startThread(agentId: agent.id, directoryId: directory.id, prompt: prompt, settings: settings, worktree: worktree)
        await refresh(host.id)
        return thread
    }

    // MARK: Background

    func backgroundRefresh() async {
        await refreshAll(notify: true)
        scheduleBackgroundRefresh()
    }

    func scheduleBackgroundRefresh() {
        guard !hosts.isEmpty else { return }
        WKApplication.shared().scheduleBackgroundRefresh(
            withPreferredDate: Date(timeIntervalSinceNow: 15 * 60),
            userInfo: nil
        ) { _ in }
    }
}
