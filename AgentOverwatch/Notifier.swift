import Foundation
import UserNotifications
import WatchKit

/// Local notifications with actionable buttons, so you can approve a tool call
/// or dictate a reply straight from the notification.
enum Notifier {
    static let approvalCategory = "APPROVAL"
    static let replyCategory = "REPLY"
    /// The agent asked you something: answered in the app (the options vary per question).
    static let questionCategory = "QUESTION"
    static let allowAction = "ALLOW"
    static let rejectAction = "REJECT"
    static let replyAction = "REPLY"
    static let doneAction = "DONE"
    static let openAction = "OPEN"

    /// Keys in a notification's payload: the same for local ones and the bridge's pushes (contract/push.json).
    enum Key {
        static let host = "hostID"
        static let thread = "threadID"
        static let input = "inputID"
        static let allowOption = "allowOptionID"
        static let rejectOption = "rejectOptionID"
    }

    static func setUp(delegate: UNUserNotificationCenterDelegate) {
        let center = UNUserNotificationCenter.current()
        center.delegate = delegate
        let allow = UNNotificationAction(identifier: allowAction, title: "Allow once", options: [])
        let reject = UNNotificationAction(identifier: rejectAction, title: "Reject", options: [.destructive])
        let reply = UNTextInputNotificationAction(
            identifier: replyAction, title: "Reply", options: [],
            textInputButtonTitle: "Send", textInputPlaceholder: "Reply to agent"
        )
        let done = UNNotificationAction(identifier: doneAction, title: "Mark done", options: [.destructive])
        // Brings the app forward on the thread (handled like a tap on the notification).
        let open = UNNotificationAction(identifier: openAction, title: "Open", options: [.foreground])
        center.setNotificationCategories([
            UNNotificationCategory(identifier: approvalCategory, actions: [allow, open, reject], intentIdentifiers: []),
            UNNotificationCategory(identifier: replyCategory, actions: [reply, open, done], intentIdentifiers: []),
            UNNotificationCategory(identifier: questionCategory, actions: [open], intentIdentifiers: []),
        ])
        #if DEBUG && targetEnvironment(simulator)
        // Scripted simulator runs (see AppModel.seedDevHostIfNeeded) can't tap the permission alert.
        if ProcessInfo.processInfo.environment["OVERWATCH_DEV_SKIP_NOTIFICATION_PROMPT"] == "1" { return }
        #endif
        center.requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    static func postInput(_ p: PendingInput, host: Host) {
        let content = UNMutableNotificationContent()
        content.title = p.threadTitle
        content.threadIdentifier = p.threadId
        if let questions = p.questions, !questions.isEmpty {
            content.subtitle = "Has a question"
            content.body = questions
                .map { q in ([q.text] + (q.options.isEmpty ? [] : [q.options.map(\.label).joined(separator: " / ")])).joined(separator: "\n") }
                .joined(separator: "\n")
            content.categoryIdentifier = questionCategory
        } else {
            content.subtitle = "Needs approval"
            content.body = [p.title, p.detail].compactMap { $0 }.joined(separator: "\n")
            content.categoryIdentifier = approvalCategory
        }
        content.sound = .default
        content.interruptionLevel = .timeSensitive
        content.userInfo = [
            Key.host: host.id.uuidString,
            Key.input: p.id,
            Key.thread: p.threadId,
            Key.allowOption: p.allowOnce?.optionId ?? "",
            Key.rejectOption: p.rejectOnce?.optionId ?? "",
        ]
        post(id: "perm-\(p.id)", content)
    }

    static func postReply(_ t: ThreadSummary, host: Host) {
        let content = UNMutableNotificationContent()
        content.title = t.title
        content.threadIdentifier = t.id
        content.subtitle = "Your turn"
        content.body = [t.preview, t.turnSummary].compactMap { $0 }.joined(separator: "\n")
        content.sound = .default
        content.categoryIdentifier = replyCategory
        content.userInfo = [Key.host: host.id.uuidString, Key.thread: t.id]
        post(id: "reply-\(t.id)", content)
    }

    private static func post(id: String, _ content: UNNotificationContent) {
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }

    /// Handle a tap on a notification action. Returns a route to open, if any.
    @MainActor
    static func handle(_ response: UNNotificationResponse) async -> Route? {
        let info = response.notification.request.content.userInfo
        guard let hostString = info[Key.host] as? String, let hostID = UUID(uuidString: hostString) else { return nil }
        let model = AppModel.shared
        let threadID = info[Key.thread] as? String
        do {
            switch response.actionIdentifier {
            case allowAction, rejectAction:
                let key = response.actionIdentifier == allowAction ? Key.allowOption : Key.rejectOption
                guard let inputID = info[Key.input] as? String,
                      let optionID = info[key] as? String, !optionID.isEmpty else { break }
                try await model.approve(hostID: hostID, inputID: inputID, optionID: optionID)
                WKInterfaceDevice.current().play(.success)
                return nil
            case replyAction:
                guard let threadID, let text = (response as? UNTextInputNotificationResponse)?.userText,
                      !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { break }
                try await model.reply(hostID: hostID, threadID: threadID, text: text)
                WKInterfaceDevice.current().play(.success)
                return nil
            case doneAction:
                guard let threadID else { break }
                try await model.markDone(hostID: hostID, threadID: threadID)
                WKInterfaceDevice.current().play(.success)
                return nil
            default:
                break
            }
        } catch {
            WKInterfaceDevice.current().play(.failure)
        }
        return threadID.map { .thread(hostID: hostID, threadID: $0) }
    }
}
