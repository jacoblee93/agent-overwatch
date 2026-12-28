import CryptoKit
import XCTest
@testable import Agent_Overwatch

/// The bridge's real output (contract/*.json, written by bridge/test/contract.test.ts) must
/// mean the same thing to the app. If one of these fails after a bridge change, the app and the
/// bridge have drifted apart.
final class ContractTests: XCTestCase {
    private func fixture(_ name: String) throws -> Data {
        // The tests run in the simulator, which reads the Mac's file system.
        let root = URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        return try Data(contentsOf: root.appending(path: "contract/\(name)"))
    }

    private func json(_ name: String) throws -> [String: Any] {
        try XCTUnwrap(JSONSerialization.jsonObject(with: fixture(name)) as? [String: Any])
    }

    func testOverviewDecodes() throws {
        let ov = try JSONDecoder().decode(Overview.self, from: fixture("overview.json"))
        XCTAssertEqual(ov.host.name, "my-mac")
        XCTAssertEqual(ov.pending.map(\.kind), [.approval, .question])

        let approval = ov.pending[0]
        XCTAssertFalse(approval.isQuestion)
        XCTAssertEqual(approval.title, "Run `pnpm test`")
        XCTAssertEqual(approval.allowOnce?.optionId, "approve")
        XCTAssertEqual(approval.rejectOnce?.optionId, "reject")
        XCTAssertEqual(approval.alwaysAllowCommand, "pnpm test")

        let question = ov.pending[1]
        XCTAssertTrue(question.isQuestion)
        let q = try XCTUnwrap(question.questions?.first)
        XCTAssertEqual(q.options.map(\.label), ["Redis", "SQLite"])
        XCTAssertEqual(q.options.first?.description, "Fast, needs a server")
        XCTAssertEqual(q.textField, "question_0_custom")
        XCTAssertFalse(q.multiSelect)

        let statuses = Dictionary(uniqueKeysWithValues: ov.threads.map { ($0.title, $0.status) })
        XCTAssertEqual(statuses, ["Deploy": .needsInput, "Pick a cache": .needsInput, "Say hi": .awaitingReply])
        // Each waiting thread points at its pending input.
        let refs = ov.threads.compactMap(\.pendingInput)
        XCTAssertEqual(Set(refs.map(\.id)), Set(ov.pending.map(\.id)))
        XCTAssertEqual(ov.threads.first { $0.title == "Pick a cache" }?.statusLabel, "Has a question")
    }

    func testThreadDecodes() throws {
        let thread = try JSONDecoder().decode(ThreadDetail.self, from: fixture("thread-question.json"))
        XCTAssertEqual(thread.status, .needsInput)
        XCTAssertEqual(thread.pendingInput?.kind, .question)
        XCTAssertFalse(thread.transcript.isEmpty)
        XCTAssertFalse(thread.transcript.contains { $0.kind == .unknown })
    }

    func testOutsideThreadsDecode() throws {
        struct Fixture: Decodable { let list: OutsideThreads; let opened: ThreadSummary }
        let f = try JSONDecoder().decode(Fixture.self, from: fixture("outside-threads.json"))
        XCTAssertEqual(f.list.sessions.map(\.title), ["Triage the backlog"])
        XCTAssertEqual(f.opened.status, .opened)
        XCTAssertFalse(f.opened.status.canMarkDone)
        XCTAssertFalse(f.opened.status.isBusy)
    }

    /// The bridge's pushes use the categories and keys Notifier registers and reads.
    func testPushPayloadsMatchNotifier() throws {
        let push = try json("push.json")
        func payload(_ kind: String) throws -> [String: Any] {
            try XCTUnwrap((push[kind] as? [String: Any])?["payload"] as? [String: Any])
        }
        func category(_ p: [String: Any]) -> String? { (p["aps"] as? [String: Any])?["category"] as? String }

        let approval = try payload("approval")
        XCTAssertEqual(category(approval), Notifier.approvalCategory)
        for key in [Notifier.Key.host, Notifier.Key.thread, Notifier.Key.input, Notifier.Key.allowOption, Notifier.Key.rejectOption] {
            XCTAssertNotNil(approval[key] as? String, "approval push is missing \(key)")
        }
        XCTAssertEqual(approval[Notifier.Key.allowOption] as? String, "yes")

        let question = try payload("question")
        XCTAssertEqual(category(question), Notifier.questionCategory)
        XCTAssertNotNil(question[Notifier.Key.input] as? String)

        let reply = try payload("reply")
        XCTAssertEqual(category(reply), Notifier.replyCategory)
        XCTAssertNotNil(reply[Notifier.Key.thread] as? String)
        XCTAssertNotNil(UUID(uuidString: reply[Notifier.Key.host] as? String ?? ""))
    }

    /// The watch's half of the pairing handshake computes the same MACs as the bridge.
    func testPairingMACs() throws {
        let v = try json("pairing.json")
        func s(_ key: String) throws -> String { try XCTUnwrap(v[key] as? String) }
        let code = try s("code")

        let watchMessage = Pairing.watchMacMessage(
            fingerprint: try s("fingerprint"), publicKey: try s("publicKey"), nonce: try s("nonce"),
            deviceName: try s("deviceName"), replaces: try s("replaces")
        )
        XCTAssertEqual(watchMessage, try s("watchMessage"))
        XCTAssertEqual(Pairing.mac(watchMessage, code: code).base64EncodedString(), try s("watchMac"))

        let bridgeMessage = Pairing.bridgeMacMessage(
            fingerprint: try s("fingerprint"), nonce: try s("nonce"),
            clientCert: try XCTUnwrap(Data(base64Encoded: s("clientCert"))), caCert: try XCTUnwrap(Data(base64Encoded: s("caCert"))),
            token: try s("token"), deviceId: try s("deviceId")
        )
        XCTAssertEqual(bridgeMessage, try s("bridgeMessage"))
        XCTAssertEqual(Pairing.mac(bridgeMessage, code: code).base64EncodedString(), try s("bridgeMac"))
    }

    /// What the question form sends is exactly what the bridge's tests check it accepts.
    func testQuestionAnswers() throws {
        struct Case: Decodable {
            let name: String
            let questions: [AgentQuestion]
            let picks: [String: [String]]
            let typed: [String: String]
        }
        let cases = try JSONDecoder().decode([Case].self, from: fixture("answers.json"))
        let expected = try XCTUnwrap(JSONSerialization.jsonObject(with: fixture("answers.json")) as? [[String: Any]])
        XCTAssertFalse(cases.isEmpty)
        for (c, raw) in zip(cases, expected) {
            let answers = AgentQuestion.answers(c.questions, picks: c.picks.mapValues(Set.init), typed: c.typed)
            XCTAssertEqual(answers as NSDictionary, raw["answers"] as? NSDictionary, c.name)
        }
    }
}
