import XCTest
@testable import Agent_Overwatch

/// The app's logic that doesn't need a bridge or a screen.
final class LogicTests: XCTestCase {
    private func overview() throws -> Overview {
        let root = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        return try JSONDecoder().decode(Overview.self, from: Data(contentsOf: root.appending(path: "contract/overview.json")))
    }

    // MARK: Inbox

    func testInboxPutsApprovalsAndQuestionsFirst() throws {
        let host = UUID()
        let items = Inbox.items([(host, try overview())])
        let kinds = items.map { item -> String in
            switch item {
            case .input: "input"
            case .reply: "reply"
            case .failed: "failed"
            }
        }
        XCTAssertEqual(kinds, ["input", "input", "reply"])
    }

    func testArrivalsAreReportedOnce() throws {
        var tracker = ArrivalTracker()
        let ov = try overview()
        let first = tracker.arrivals(in: ov)
        XCTAssertEqual(first.inputs.count, 2)
        XCTAssertEqual(first.replies.map(\.title), ["Say hi"])
        let again = tracker.arrivals(in: ov)
        XCTAssertTrue(again.inputs.isEmpty)
        XCTAssertTrue(again.replies.isEmpty)
    }

    func testPairedMacStatus() throws {
        let host = Host(id: UUID(), name: "My Mac", baseURL: URL(string: "https://my-mac.tailnet.ts.net")!)
        let seen = Date(timeIntervalSince1970: 1_700_000_042)
        let mac = Inbox.pairedMac(host, state: HostState(overview: try overview(), lastUpdated: seen))
        XCTAssertEqual(mac.address, "my-mac.tailnet.ts.net")
        XCTAssertNil(mac.problem)
        XCTAssertEqual(mac.waiting, 3) // two waiting on an approval or question, one on a reply
        XCTAssertEqual(mac.working, 0)
        XCTAssertEqual(mac.lastSeen, Date(timeIntervalSince1970: 1_700_000_040)) // to the minute

        let down = Inbox.pairedMac(host, state: HostState(problem: .unreachable(offline: false)))
        XCTAssertEqual(down.problem, HostProblem.unreachable(offline: false).title)
    }

    // MARK: Questions

    func testAnswersLeaveOutBlanksAndKeepOptionOrder() {
        let q = AgentQuestion(
            id: "q", header: nil, text: "Which?",
            options: ["a", "b", "c"].map { AgentQuestion.Option(value: $0, label: $0.uppercased(), description: nil) },
            multiSelect: true, textField: "q_custom"
        )
        let answers = AgentQuestion.answers([q], picks: ["q": ["c", "a"]], typed: ["q_custom": "   "])
        XCTAssertEqual(answers as NSDictionary, ["q": ["a", "c"]] as NSDictionary)
        XCTAssertTrue(AgentQuestion.answers([q], picks: [:], typed: [:]).isEmpty)
    }

    // MARK: Pairing links

    func testPairingLinkParsing() throws {
        let link = try XCTUnwrap(PairingLink(url: URL(string: "agentoverwatch://pair?h=my-mac.tailnet.ts.net&c=123412341234&n=My%20Mac")!))
        XCTAssertEqual(link.host, "my-mac.tailnet.ts.net")
        XCTAssertEqual(link.code, "123412341234")
        XCTAssertEqual(link.name, "My Mac")
        // Hand-off to the watch and back.
        XCTAssertEqual(PairingLink(message: link.message), link)
    }

    func testPairingLinkRejectsBadInput() {
        for raw in [
            "agentoverwatch://pair?h=my-mac&c=1234",                       // short code
            "agentoverwatch://pair?h=https://evil.example&c=123412341234",  // a URL, not a host
            "agentoverwatch://pair?h=me@evil.example&c=123412341234",       // credentials
            "https://pair?h=my-mac&c=123412341234",                          // wrong scheme
        ] {
            XCTAssertNil(PairingLink(url: URL(string: raw)!), raw)
        }
    }

    func testStaleHandOffIsIgnored() throws {
        let link = try XCTUnwrap(PairingLink(host: "my-mac", code: "123412341234", name: ""))
        var message = link.message
        message["sentAt"] = Date.now.timeIntervalSince1970 - 6 * 60 // past the bridge's 5-minute window
        XCTAssertNil(PairingLink(message: message))
    }

    func testPairingUpdateRoundTrip() {
        for state in [PairingUpdate.State.pairing, .paired, .failed("Wrong code")] {
            let update = PairingUpdate(code: "123412341234", state: state)
            XCTAssertEqual(PairingUpdate(message: update.message), update)
        }
        XCTAssertNil(PairingUpdate(message: ["kind": "pairing", "code": "1234", "state": "paired"]))
        XCTAssertNil(PairingUpdate(message: ["kind": "pairing", "code": "123412341234", "state": "other"]))
        XCTAssertNil(PairingUpdate(message: PairingLink(host: "my-mac", code: "123412341234", name: "")!.message))
    }

    func testPairingURLFromTypedAddress() {
        XCTAssertEqual(Pairing.pairingURL(from: "my-mac.tailnet.ts.net")?.absoluteString, "https://my-mac.tailnet.ts.net:8443")
        XCTAssertEqual(Pairing.pairingURL(from: "localhost")?.absoluteString, "https://localhost:7880")
    }

    /// The device id must survive a relaunch, or a re-pair can't revoke the pairing it replaces.
    func testSavedHostKeepsEveryField() throws {
        let host = Host(
            id: UUID(), name: "My Mac", baseURL: URL(string: "https://my-mac.tailnet.ts.net")!,
            auth: .mtls, caCertificate: Data([1, 2, 3]), deviceID: "00000000-0000-4000-8000-000000000001"
        )
        XCTAssertEqual(try JSONDecoder().decode(Host.self, from: JSONEncoder().encode(host)), host)
    }

    func testWatchVersionReachesTheIPhone() {
        XCTAssertEqual(AppVersion.watch(from: PairedMac.context([])), AppVersion.current)
        XCTAssertNil(AppVersion.watch(from: [:]))
    }

    // MARK: Host problems

    func testCancelledIsOnlyAProblemWhenTheDelegateRefusedTheHandshake() {
        let cancelled = URLError(.cancelled)
        XCTAssertNil(HostProblem.classify(cancelled, auth: .mtls))
        XCTAssertNil(HostProblem.classify(CancellationError(), auth: .mtls))
        XCTAssertEqual(HostProblem.classify(cancelled, auth: .mtls, rejection: .serverCertificate), .untrusted)
        XCTAssertEqual(HostProblem.classify(cancelled, auth: .mtls, rejection: .missingIdentity), .missingCredentials)
        XCTAssertEqual(HostProblem.classify(URLError(.notConnectedToInternet), auth: .mtls), .unreachable(offline: true))
    }

    // MARK: New branch defaults

    /// The fixture with its directory in a git repo and its threads given `statuses` (no worktrees).
    private func overview(gitThreads statuses: [String]) throws -> Overview {
        let root = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        var json = try JSONSerialization.jsonObject(with: Data(contentsOf: root.appending(path: "contract/overview.json"))) as! [String: Any]
        json["directories"] = [["id": "project", "name": "project", "git": true]]
        let template = (json["threads"] as! [[String: Any]])[0]
        json["threads"] = statuses.enumerated().map { i, status in
            var t = template
            t["id"] = "t\(i)"
            t["status"] = status
            t["pendingInput"] = nil
            return t
        }
        return try JSONDecoder().decode(Overview.self, from: JSONSerialization.data(withJSONObject: json))
    }

    func testWorktreeAutoIsOnForIssueWorkAndBusyCheckouts() throws {
        let quiet = try overview(gitThreads: ["awaiting_reply", "done"])
        let dir = quiet.directories[0]
        XCTAssertFalse(quiet.startsInWorktree(dir, mode: .auto, seeded: false))
        XCTAssertTrue(quiet.startsInWorktree(dir, mode: .auto, seeded: true))
        XCTAssertTrue(quiet.startsInWorktree(dir, mode: .yes, seeded: false))

        let busy = try overview(gitThreads: ["working"])
        XCTAssertTrue(busy.startsInWorktree(dir, mode: .auto, seeded: false))
        XCTAssertFalse(busy.startsInWorktree(dir, mode: .no, seeded: true))

        // Not a git repo: never.
        let plain = NamedRef(id: "project", name: "project", git: false)
        XCTAssertFalse(busy.startsInWorktree(plain, mode: .yes, seeded: true))
    }

    func testWorktreeModeIsRememberedPerDirectory() {
        defer { UserDefaults.standard.removeObject(forKey: "worktreeMode.test-dir") }
        XCTAssertEqual(WorktreeMode.saved(for: "test-dir"), .auto)
        WorktreeMode.no.save(for: "test-dir")
        XCTAssertEqual(WorktreeMode.saved(for: "test-dir"), .no)
    }
}
