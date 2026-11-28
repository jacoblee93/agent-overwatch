import Foundation

/// What's waiting on you across hosts, and what just arrived. Pure functions of the
/// hosts' overviews, so they're easy to test.
enum Inbox {
    /// Approvals and questions first, then threads waiting for your reply or with an error, newest first.
    static func items(_ overviews: [(hostID: UUID, overview: Overview)]) -> [InboxItem] {
        var items: [InboxItem] = []
        for (hostID, ov) in overviews {
            items += ov.pending.map { .input(hostID: hostID, $0) }
            for t in ov.threads {
                if t.status == .awaitingReply || t.status == .disconnected { items.append(.reply(hostID: hostID, t)) }
                if t.status == .error { items.append(.failed(hostID: hostID, t)) }
            }
        }
        return items.sorted { lhs, rhs in
            switch (lhs, rhs) {
            case (.input, .reply), (.input, .failed): true
            case (.reply, .input), (.failed, .input): false
            default: lhs.sortDate > rhs.sortDate
            }
        }
    }

    /// How a host is doing, for the iPhone app's list.
    static func pairedMac(_ host: Host, state: HostState?) -> PairedMac {
        let threads = state?.overview?.threads ?? []
        return PairedMac(
            id: host.id.uuidString,
            name: host.name,
            address: host.baseURL.host() ?? host.baseURL.absoluteString,
            problem: state?.problem?.title,
            // To the minute, so polls that change nothing don't resend it.
            lastSeen: state?.lastUpdated.map { Date(timeIntervalSince1970: ($0.timeIntervalSince1970 / 60).rounded(.down) * 60) },
            working: threads.filter { $0.status == .working || $0.status == .starting }.count,
            waiting: threads.filter { $0.status == .needsInput || $0.status == .awaitingReply }.count
        )
    }
}

/// Spots approvals, questions and finished turns the watch hasn't seen yet (to buzz or notify once).
struct ArrivalTracker {
    private var seenInputIDs = Set<String>()
    private var seenReplyKeys = Set<String>()

    /// What's new in this overview since the last call. Everything counts as seen afterwards.
    mutating func arrivals(in ov: Overview) -> (inputs: [PendingInput], replies: [ThreadSummary]) {
        let inputs = ov.pending.filter { seenInputIDs.insert($0.id).inserted }
        // A thread can finish several turns: each turn is new (keyed by when it was updated).
        let replies = ov.threads.filter { $0.status == .awaitingReply && seenReplyKeys.insert("\($0.id)@\(Int($0.updatedAt))").inserted }
        return (inputs, replies)
    }
}
