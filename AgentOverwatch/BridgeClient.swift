import Foundation

enum BridgeError: LocalizedError {
    case unauthorized
    /// The bridge no longer recognizes this watch's certificate.
    case revoked
    case http(Int, String)
    case notConfigured

    var errorDescription: String? {
        switch self {
        case .unauthorized: "Not authorized. Re-pair this host."
        case .revoked: "This watch was revoked or the bridge was reset. Pair it again."
        case let .http(code, message): message.isEmpty ? "HTTP \(code)" : message
        case .notConfigured: "Host is missing its token. Re-pair it."
        }
    }
}

/// Thin async client for the AgentOverwatch bridge HTTP API.
struct BridgeClient {
    let baseURL: URL
    let token: String
    /// Plain HTTPS session for token hosts, or a pinned mTLS session for paired hosts.
    let session: URLSession

    static func configuration() -> URLSessionConfiguration {
        let config = URLSessionConfiguration.default
        // Long-polls are held for up to 25s by the bridge.
        config.timeoutIntervalForRequest = 40
        config.waitsForConnectivity = false
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.urlCache = nil
        return config
    }

    static let plainSession = URLSession(configuration: configuration())

    private static let decoder = JSONDecoder()
    private struct ErrorBody: Codable {
        let error: String
        let code: String?
    }
    private struct OK: Codable { let ok: Bool }

    // MARK: Overview

    func overview(since: Int? = nil, wait: Int = 0) async throws -> Overview {
        var items: [URLQueryItem] = []
        if let since, wait > 0 {
            items = [URLQueryItem(name: "since", value: String(since)), URLQueryItem(name: "wait", value: String(wait))]
        }
        // A long-poll waits up to `wait` seconds on the bridge; anything much longer means the connection is dead.
        return try await get("api/overview", query: items, timeout: TimeInterval(wait) + 10)
    }

    // MARK: Threads

    func thread(_ id: String, limit: Int = 80) async throws -> ThreadDetail {
        try await get("api/threads/\(id)", query: [URLQueryItem(name: "limit", value: String(limit))])
    }

    /// An agent's threads from elsewhere. The bridge starts the agent to ask, so this can take a few seconds.
    func outsideThreads(agentId: String) async throws -> [OutsideThread] {
        let r: OutsideThreads = try await get("api/agents/\(agentId)/sessions", timeout: 45)
        return r.sessions
    }

    /// Load one of those to read; it becomes one of your threads when you reply.
    func openOutside(_ thread: OutsideThread) async throws -> ThreadSummary {
        try await post("api/sessions/open", ["agentId": thread.agentId, "sessionId": thread.sessionId], timeout: 60)
    }

    /// `settings`: setting id → value, only for values that differ from the agent's defaults.
    /// `worktree`: run it on its own branch in its own git worktree.
    func startThread(agentId: String, directoryId: String, prompt: String, title: String? = nil, branch: String? = nil, settings: [String: String] = [:], worktree: Bool = false) async throws -> ThreadSummary {
        var body: [String: Any] = ["agentId": agentId, "directoryId": directoryId, "prompt": prompt, "settings": settings, "worktree": worktree]
        if let title { body["title"] = title }
        if let branch, !branch.isEmpty { body["branch"] = branch }
        return try await post("api/threads", body)
    }

    /// The model / effort / mode choices for a new thread with this agent, with its defaults
    /// as `currentValue`. Can take a few seconds the first time (the bridge starts the agent once).
    func agentSettings(agentId: String) async throws -> [ThreadSetting] {
        // The first time, the bridge starts the agent to ask (npx may even download it), so allow longer.
        let r: AgentSettings = try await get("api/agents/\(agentId)/settings", timeout: 45)
        return r.settings
    }

    @discardableResult
    func setSetting(threadId: String, id: String, value: String) async throws -> ThreadDetail {
        // The bridge may have to start the agent again and resume the session first.
        try await post("api/threads/\(threadId)/settings", ["id": id, "value": value], timeout: 45)
    }

    @discardableResult
    func sendPrompt(threadId: String, text: String) async throws -> ThreadDetail {
        // The bridge may have to start the agent again and resume the session first.
        try await post("api/threads/\(threadId)/prompt", ["text": text], timeout: 45)
    }

    @discardableResult
    func cancel(threadId: String) async throws -> ThreadDetail {
        try await post("api/threads/\(threadId)/cancel", [:])
    }

    // MARK: Integrations

    private struct LinearIssues: Decodable { let issues: [LinearIssue] }
    private struct PullRequests: Decodable { let pullRequests: [PullRequest] }

    func linearIssues() async throws -> [LinearIssue] {
        let r: LinearIssues = try await get("api/linear/issues", timeout: 30)
        return r.issues
    }

    /// Your open PRs in this directory's GitHub repo.
    func pullRequests(directoryID: String) async throws -> [PullRequest] {
        let r: PullRequests = try await get("api/github/prs", query: [URLQueryItem(name: "directory", value: directoryID)], timeout: 30)
        return r.pullRequests
    }

    func pullRequestDetail(_ pr: PullRequest) async throws -> PullRequestDetail {
        try await get("api/github/prs/\(pr.owner)/\(pr.repo)/\(pr.number)", timeout: 30)
    }

    struct PushRegistration: Decodable { let ok: Bool; let pushEnabled: Bool }

    /// Tell the bridge where to send Apple push notifications for this watch.
    func registerPush(token: String, environment: String, hostID: UUID, relayHandle: String? = nil) async throws -> PushRegistration {
        var body: [String: Any] = ["token": token, "environment": environment, "hostId": hostID.uuidString]
        if let relayHandle { body["relayHandle"] = relayHandle }
        return try await post("api/push/register", body)
    }

    /// Resolve a thread: off the inbox and the agent ring; replying picks it back up.
    @discardableResult
    func markDone(threadId: String) async throws -> ThreadDetail {
        try await post("api/threads/\(threadId)/done", [:])
    }

    struct Deleted: Decodable { let ok: Bool; let keptWorktree: String? }

    /// Delete a thread. `keptWorktree` says why its worktree was kept (it had work in it).
    @discardableResult
    func close(threadId: String) async throws -> Deleted {
        try await post("api/threads/\(threadId)/close", [:])
    }

    /// Answer an approval. `optionId == nil` dismisses it (or skips a question).
    /// With `remember`, an allow also adds the call's command to the bridge's approval rules.
    func approve(inputId: String, optionId: String?, remember: Bool = false) async throws {
        var body: [String: Any] = optionId.map { ["optionId": $0] } ?? ["cancel": true]
        if remember { body["remember"] = true }
        let _: OK = try await post("api/inputs/\(inputId)", body)
    }

    /// Answers to the agent's questions: `[field: value]` or `[field: [values]]` for multi-select.
    func answerQuestions(inputId: String, answers: [String: Any]) async throws {
        let _: OK = try await post("api/inputs/\(inputId)", ["answers": answers])
    }

    // MARK: Plumbing

    /// Ordinary requests answer in milliseconds; a short timeout notices a dead connection quickly
    /// (AppModel then starts over with a fresh one).
    static let requestTimeout: TimeInterval = 15

    private func get<T: Decodable>(_ path: String, query: [URLQueryItem] = [], timeout: TimeInterval = requestTimeout) async throws -> T {
        var url = baseURL.appending(path: path)
        if !query.isEmpty { url.append(queryItems: query) }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return try await send(req)
    }

    private func post<T: Decodable>(_ path: String, _ body: [String: Any], timeout: TimeInterval = requestTimeout) async throws -> T {
        var req = URLRequest(url: baseURL.appending(path: path), timeoutInterval: timeout)
        req.httpMethod = "POST"
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        return try await send(req)
    }

    private func send<T: Decodable>(_ req: URLRequest) async throws -> T {
        let (data, response) = try await session.data(for: req)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200 ..< 300).contains(status) else {
            let body = try? Self.decoder.decode(ErrorBody.self, from: data)
            if body?.code == "device_revoked" { throw BridgeError.revoked }
            if status == 401 { throw BridgeError.unauthorized }
            throw BridgeError.http(status, body?.error ?? "")
        }
        return try Self.decoder.decode(T.self, from: data)
    }
}
