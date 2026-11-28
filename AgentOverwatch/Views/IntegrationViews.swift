import SwiftUI

// MARK: - Shared

/// Hosts with an integration turned on (logged in on the host).
@MainActor private func hosts(_ model: AppModel, _ enabled: (Integrations) -> Bool) -> [Host] {
    model.hosts.filter { model.overview(for: $0.id)?.integrations.map(enabled) == true }
}

/// Loads something per host, with loading / error states.
private struct PerHost<Item: Hashable>: Hashable {
    var items: [Item] = []
    var error: String?
    var loaded = false
}

private func plain(_ markdown: String) -> AttributedString {
    (try? AttributedString(markdown: markdown, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(markdown)
}

// MARK: - Linear

struct LinearListView: View {
    @Environment(AppModel.self) private var model
    @State private var results: [UUID: PerHost<LinearIssue>] = [:]

    var body: some View {
        let hosts = hosts(model) { $0.linear }
        List {
            if hosts.isEmpty {
                Text("Linear isn't set up. On the host, run `overwatch linear login`.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            ForEach(hosts) { host in
                let r = results[host.id] ?? PerHost()
                Section(hosts.count > 1 ? host.name : "Assigned to you") {
                    if let error = r.error {
                        Text(error).font(.footnote).foregroundStyle(Theme.halt)
                    } else if !r.loaded {
                        ProgressView()
                    } else if r.items.isEmpty {
                        Text("Nothing open is assigned to you.").font(.footnote).foregroundStyle(.secondary)
                    }
                    ForEach(r.items) { issue in
                        NavigationLink(value: Route.linearIssue(hostID: host.id, issue)) {
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 4) {
                                    Text(issue.identifier).foregroundStyle(Theme.signal)
                                    Text(issue.state).foregroundStyle(.secondary).lineLimit(1)
                                }
                                .font(.caption2)
                                Text(issue.title).font(.headline).lineLimit(3)
                            }
                        }
                    }
                }
            }
        }
        .navigationTitle("Linear")
        .task { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        for host in hosts(model, { $0.linear }) {
            guard let client = model.client(for: host.id) else { continue }
            do {
                results[host.id] = PerHost(items: try await client.linearIssues(), loaded: true)
            } catch {
                results[host.id] = PerHost(error: error.localizedDescription, loaded: true)
            }
        }
    }
}

struct LinearIssueView: View {
    let hostID: UUID
    let issue: LinearIssue

    var body: some View {
        List {
            Section {
                VStack(alignment: .leading, spacing: 3) {
                    Text("\(issue.identifier) · \(issue.state)").font(.caption2).foregroundStyle(Theme.signal)
                    Text(issue.title).font(.headline)
                }
                .listRowBackground(Color.clear)
            }
            Section {
                NavigationLink(value: Route.newThreadSeeded(seed)) {
                    Label("Start thread", systemImage: "plus")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(Theme.onBeacon)
                        .frame(maxWidth: .infinity)
                }
                .listRowBackground(Capsule().fill(Theme.beacon))
            }
            if !issue.description.isEmpty {
                Section("Description") {
                    Text(plain(issue.description)).font(.footnote)
                }
            }
        }
        .navigationTitle(issue.identifier)
    }

    private var seed: NewThreadSeed {
        var c = "Linear issue \(issue.identifier): \(issue.title)\n\(issue.url)"
        if !issue.branchName.isEmpty { c += "\nIf you change code, put it on the branch `\(issue.branchName)` (Linear's suggested branch)." }
        if !issue.description.isEmpty { c += "\n\nIssue description:\n\(issue.description.prefix(6000))" }
        return NewThreadSeed(
            label: issue.identifier, title: issue.title, context: c,
            actions: [
                .init(label: "Work on it", symbol: "hammer.fill", instruction: "Work on this Linear issue."),
                .init(label: "Plan", symbol: "list.bullet.clipboard", instruction: "Investigate this Linear issue and propose a plan. Don't change any code yet."),
            ],
            branch: issue.branchName.isEmpty ? nil : issue.branchName, hostID: hostID)
    }
}

// MARK: - GitHub

/// CI / review / conflict / unresolved-comment indicators for a PR.
struct PullRequestBadges: View {
    let pr: PullRequest

    var body: some View {
        HStack(spacing: 6) {
            if let ci = pr.ci {
                Image(systemName: ciSymbol(ci)).foregroundStyle(ciColor(ci)).accessibilityLabel("CI \(ci.lowercased())")
            }
            switch pr.review {
            case "APPROVED": Image(systemName: "checkmark.seal.fill").foregroundStyle(Theme.ok).accessibilityLabel("Approved")
            case "CHANGES_REQUESTED": Image(systemName: "exclamationmark.bubble.fill").foregroundStyle(Theme.beacon).accessibilityLabel("Changes requested")
            default: EmptyView()
            }
            if pr.conflicts {
                Image(systemName: "arrow.triangle.merge").foregroundStyle(Theme.halt).accessibilityLabel("Merge conflicts")
            }
            if pr.unresolvedThreads > 0 {
                Label("\(pr.unresolvedThreads)", systemImage: "text.bubble").foregroundStyle(.secondary)
                    .accessibilityLabel("\(pr.unresolvedThreads) unresolved comment\(pr.unresolvedThreads == 1 ? "" : "s")")
            }
            if let n = pr.threadIds?.count, n > 0 {
                Image(systemName: "link").foregroundStyle(Theme.signal).accessibilityLabel("Linked to a thread")
            }
        }
        .font(.caption2)
        .labelStyle(.titleAndIcon)
    }
}

func ciSymbol(_ state: String) -> String {
    switch state {
    case "SUCCESS": "checkmark.circle.fill"
    case "FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED": "xmark.circle.fill"
    case "CANCELLED": "slash.circle"
    case "SKIPPED", "NEUTRAL": "minus.circle"
    default: "clock.fill"
    }
}

func ciColor(_ state: String) -> Color {
    switch state {
    case "SUCCESS": Theme.ok
    case "FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED": Theme.halt
    case "CANCELLED", "SKIPPED", "NEUTRAL": .secondary
    default: Theme.beacon
    }
}

struct PullRequestRow: View {
    let pr: PullRequest
    /// Smaller, for a PR linked from a thread rather than in a list of them.
    var compact = false

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 4) {
                Text("\(pr.repo)#\(String(pr.number))").foregroundStyle(.secondary).lineLimit(1)
                if pr.draft { Text("Draft").foregroundStyle(.secondary) }
            }
            .font(.caption2)
            Text(pr.title).font(compact ? .footnote.weight(.semibold) : .headline).lineLimit(compact ? 2 : 3)
            PullRequestBadges(pr: pr)
        }
    }
}

/// Your open PRs in the current project's repo (switch projects on the home screen).
struct PullRequestListView: View {
    @Environment(AppModel.self) private var model
    @State private var result = PerHost<PullRequest>()
    @State private var loadedFor: String?

    var body: some View {
        let project = model.currentProject
        let key = project.map { "\($0.host.id)/\($0.directory.id)" }
        List {
            Section {
                NavigationLink(value: Route.project) {
                    Label(project?.directory.name ?? "Choose a project", systemImage: "folder")
                        .lineLimit(1)
                }
            } footer: {
                if let project, model.hosts.count > 1 { Text(project.host.name) }
            }
            if let project, model.overview(for: project.host.id)?.integrations?.github != true {
                Text("GitHub isn't set up on \(project.host.name). On the host, install the GitHub CLI and run `gh auth login`.")
                    .font(.footnote).foregroundStyle(.secondary)
            } else if project != nil {
                Section("Your open PRs") {
                    if let error = result.error {
                        Text(error).font(.footnote).foregroundStyle(Theme.halt)
                    } else if !result.loaded || loadedFor != key {
                        ProgressView()
                    } else if result.items.isEmpty {
                        Text("No open pull requests here.").font(.footnote).foregroundStyle(.secondary)
                    }
                    if loadedFor == key {
                        ForEach(result.items) { pr in
                            NavigationLink(value: Route.pullRequest(hostID: project!.host.id, pr)) { PullRequestRow(pr: pr) }
                        }
                    }
                }
            }
        }
        .navigationTitle("Pull requests")
        .task(id: key) { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        guard let project = model.currentProject, let client = model.client(for: project.host.id) else { return }
        let key = "\(project.host.id)/\(project.directory.id)"
        if loadedFor != key { result = PerHost() }
        do {
            result = PerHost(items: try await client.pullRequests(directoryID: project.directory.id), loaded: true)
        } catch {
            result = PerHost(error: error.localizedDescription, loaded: true)
        }
        loadedFor = key
    }
}

/// Switch the current project: every host's directories.
struct ProjectPickerView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let current = model.currentProject
        List {
            ForEach(model.hosts) { host in
                let dirs = model.overview(for: host.id)?.directories ?? []
                Section(model.hosts.count > 1 ? host.name : "Projects") {
                    if dirs.isEmpty {
                        Text("No directories yet. On the host, run `overwatch dirs add` in a project folder.").font(.footnote).foregroundStyle(.secondary)
                    }
                    ForEach(dirs) { dir in
                        Button {
                            model.setProject(hostID: host.id, directoryID: dir.id)
                            dismiss()
                        } label: {
                            HStack {
                                Label(dir.name, systemImage: dir.git == true ? "arrow.triangle.branch" : "folder")
                                Spacer()
                                if current?.host.id == host.id && current?.directory.id == dir.id {
                                    Image(systemName: "checkmark").foregroundStyle(Theme.beacon)
                                }
                            }
                        }
                    }
                }
            }
        }
        .navigationTitle("Project")
    }
}

struct PullRequestView: View {
    let hostID: UUID
    let pr: PullRequest

    @Environment(AppModel.self) private var model
    @State private var detail: PullRequestDetail?
    @State private var error: String?

    var body: some View {
        List {
            Section {
                VStack(alignment: .leading, spacing: 3) {
                    Text("\(pr.owner)/\(pr.repo)#\(String(pr.number))\(pr.draft ? " · Draft" : "")").font(.caption2).foregroundStyle(.secondary)
                    Text(pr.title).font(.headline)
                    Label(pr.branch, systemImage: "arrow.triangle.branch").font(.caption2).foregroundStyle(.secondary).lineLimit(2)
                    Text("+\(pr.additions) −\(pr.deletions) · \(pr.changedFiles) file\(pr.changedFiles == 1 ? "" : "s")")
                        .font(.caption2).foregroundStyle(.secondary)
                    PullRequestBadges(pr: pr)
                }
                .listRowBackground(Color.clear)
            }
            Section {
                NavigationLink(value: Route.newThreadSeeded(seed)) {
                    Label("Start a thread", systemImage: "plus")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(Theme.onBeacon)
                        .frame(maxWidth: .infinity)
                }
                .listRowBackground(Capsule().fill(Theme.beacon))
            }
            let linked = linkedThreads
            if !linked.isEmpty {
                Section("Threads") {
                    ForEach(linked) { t in
                        NavigationLink(value: Route.thread(hostID: hostID, threadID: t.id)) {
                            ThreadRow(thread: t, hostName: nil)
                        }
                    }
                }
            }
            if let detail {
                if !detail.checks.isEmpty {
                    Section("Checks") {
                        ForEach(detail.checks.prefix(25)) { check in
                            Label(check.name, systemImage: ciSymbol(check.state))
                                .font(.footnote)
                                .foregroundStyle(ciColor(check.state))
                                .lineLimit(2)
                        }
                        if detail.checks.count > 25 {
                            Text("+\(detail.checks.count - 25) more").font(.caption2).foregroundStyle(.secondary)
                        }
                    }
                }
            } else if let error {
                Text(error).font(.footnote).foregroundStyle(Theme.halt)
            } else {
                ProgressView()
            }
            if !pr.body.isEmpty {
                Section("Description") {
                    Text(plain(pr.body)).font(.footnote).lineLimit(30)
                }
            }
            if let comments = detail?.comments, !comments.isEmpty {
                Section("Comments · \(comments.count)") {
                    ForEach(comments) { comment in CommentRow(comment: comment) }
                }
            }
        }
        .navigationTitle("#\(String(pr.number))")
        .task { await load() }
        .refreshable { await load() }
    }

    private var linkedThreads: [ThreadSummary] {
        let ids = Set((detail?.threadIds ?? []) + (pr.threadIds ?? []))
        return (model.overview(for: hostID)?.threads ?? []).filter { ids.contains($0.id) }
    }

    /// A short reference to the PR for a new thread; the agent reads the rest (diff, comments, CI) with `gh`.
    private var seed: NewThreadSeed {
        let n = String(pr.number)
        var c = "Pull request \(pr.owner)/\(pr.repo)#\(n): \(pr.title)\n\(pr.url) (branch \(pr.branch))\n\n"
        c += "Use `gh pr view \(n) --comments`, `gh pr diff \(n)` and `gh pr checks \(n)` for the details. "
        c += "If you change anything, do it on the PR's branch (`gh pr checkout \(n)`) and push your commits to it."
        return NewThreadSeed(
            label: "PR #\(n)", title: pr.title, context: c,
            actions: [
                .init(label: "Resolve comments", symbol: "text.bubble.fill",
                      instruction: "Address the unresolved review comments on this pull request: make the changes reviewers asked for, push, and tell me what you changed and anything you'd push back on."),
                .init(label: "Review", symbol: "eye.fill",
                      instruction: "Review this pull request: read the diff and the discussion, then give me a short review of what's worth changing. Don't change any code."),
                .init(label: "Babysit", symbol: "stethoscope",
                      instruction: "Babysit this pull request until it's ready to merge: wait for CI (`gh pr checks --watch`), fix failures, address new review comments, push, and repeat. Then tell me where it stands."),
            ],
            directoryID: pr.directoryId, hostID: hostID)
    }

    private func load() async {
        guard let client = model.client(for: hostID) else { return }
        do {
            detail = try await client.pullRequestDetail(pr)
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
    }
}

private struct CommentRow: View {
    let comment: PullRequestComment

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 4) {
                Text(comment.author).font(.caption2.weight(.semibold))
                switch comment.state {
                case "APPROVED": Text("approved").font(.caption2).foregroundStyle(Theme.ok)
                case "CHANGES_REQUESTED": Text("requested changes").font(.caption2).foregroundStyle(Theme.beacon)
                default: EmptyView()
                }
            }
            if let path = comment.path {
                Text(comment.line.map { "\(shortPath(path)):\($0)" } ?? shortPath(path))
                    .font(.system(.caption2, design: .monospaced)).foregroundStyle(.secondary).lineLimit(1)
            }
            if !comment.body.isEmpty {
                Text(plain(comment.body)).font(.footnote).lineLimit(12)
            }
        }
    }

    private func shortPath(_ p: String) -> String { p.split(separator: "/").suffix(2).joined(separator: "/") }
}
