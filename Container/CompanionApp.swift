import SwiftUI
import WatchConnectivity

/// The iPhone app: a scanner for `overwatch pair`'s QR code (through the Camera app, which
/// opens agentoverwatch://pair links here), handing the address and code to the watch.
/// It also shows the Macs the watch is paired with, and how they're doing (the watch sends that).
@main
struct CompanionApp: App {
    @State private var link = WatchLink()

    var body: some Scene {
        WindowGroup {
            CompanionView()
                .environment(link)
                .onOpenURL { link.open($0) }
        }
    }
}

/// Talks to the watch app over WatchConnectivity.
@Observable
final class WatchLink: NSObject, WCSessionDelegate {
    enum Status: Equatable {
        case idle
        case sending(String)
        /// Delivered to the running watch app: it's pairing now.
        case sent(String)
        /// Queued: the watch picks it up the next time the app opens.
        case queued(String)
        case failed(String)
    }

    var status: Status = .idle
    var watchPaired = false
    var watchAppInstalled = false
    /// The Macs the watch is paired with, from its last update (nil until it has sent one).
    var macs: [PairedMac]?
    /// A link opened before the session finished activating (e.g. the app was launched by it).
    private var pending: PairingLink?

    override init() {
        super.init()
        if WCSession.isSupported() {
            WCSession.default.delegate = self
            WCSession.default.activate()
        }
    }

    func open(_ url: URL) {
        guard let pairing = PairingLink(url: url) else {
            status = .failed("That isn't a pairing code from `overwatch pair`.")
            return
        }
        send(pairing)
    }

    func send(_ pairing: PairingLink) {
        let session = WCSession.default
        guard WCSession.isSupported() else {
            status = .failed("This iPhone can't talk to an Apple Watch.")
            return
        }
        let name = pairing.name.isEmpty ? pairing.host : pairing.name
        guard session.activationState == .activated else {
            // Opening the link launched the app: send once the watch connection is up.
            pending = pairing
            status = .sending(name)
            if session.activationState == .notActivated { session.activate() }
            return
        }
        // Not gated on isWatchAppInstalled: it can lag behind (right after an update, say).
        // A real failure comes back in didFinish userInfoTransfer.
        status = .sending(name)
        if session.isReachable {
            session.sendMessage(pairing.message, replyHandler: { _ in
                Task { @MainActor in self.status = .sent(name) }
            }, errorHandler: { _ in
                // Not reachable after all: queue it for when the watch app opens.
                session.transferUserInfo(pairing.message)
                Task { @MainActor in self.status = .queued(name) }
            })
        } else {
            session.transferUserInfo(pairing.message)
            status = .queued(name)
        }
    }

    // MARK: WCSessionDelegate

    func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        let paired = session.isPaired, installed = session.isWatchAppInstalled
        let macs = PairedMac.from(context: session.receivedApplicationContext)
        Task { @MainActor in
            self.watchPaired = paired
            self.watchAppInstalled = installed
            if let macs { self.macs = macs }
            if let pending = self.pending {
                self.pending = nil
                if state == .activated { self.send(pending) } else { self.status = .failed("Couldn't connect to your Apple Watch. Is it paired with this iPhone?") }
            }
        }
    }

    /// A queued hand-off that couldn't be delivered (e.g. the watch app is missing or out of date).
    func session(_ session: WCSession, didFinish transfer: WCSessionUserInfoTransfer, error: Error?) {
        guard let error else { return }
        let message = (error as? WCError)?.code == .watchAppNotInstalled
            ? "AgentOverwatch isn't on your watch, or it's an older version. Update it, then scan again."
            : "Couldn't send it to your watch: \(error.localizedDescription)"
        Task { @MainActor in self.status = .failed(message) }
    }

    func session(_ session: WCSession, didReceiveApplicationContext context: [String: Any]) {
        guard let macs = PairedMac.from(context: context) else { return }
        Task { @MainActor in
            self.macs = macs
            // The watch paired: the hand-off is done.
            if case .queued = self.status { self.status = .idle }
        }
    }

    func sessionWatchStateDidChange(_ session: WCSession) {
        let paired = session.isPaired, installed = session.isWatchAppInstalled
        Task { @MainActor in
            self.watchPaired = paired
            self.watchAppInstalled = installed
        }
    }

    func sessionDidBecomeInactive(_ session: WCSession) {}
    func sessionDidDeactivate(_ session: WCSession) { session.activate() }
}

struct CompanionView: View {
    @Environment(WatchLink.self) private var link

    private let beacon = Color(red: 1, green: 0.698, blue: 0.247)

    var body: some View {
        NavigationStack {
            List {
                let macs = link.macs ?? []
                if macs.isEmpty {
                    Section {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("Pair your watch with your Mac").font(.title2.weight(.semibold))
                            steps
                        }
                        .padding(.vertical, 6)
                    }
                    statusSection
                } else {
                    Section {
                        ForEach(macs) { macRow($0) }
                    } header: {
                        Text("Paired with your watch")
                    } footer: {
                        Text("As of the last time AgentOverwatch was open on your watch.")
                    }
                    statusSection
                    Section("Pair another Mac") { steps.padding(.vertical, 4) }
                }
                if !link.watchPaired || !link.watchAppInstalled {
                    Section {
                        Label(
                            !link.watchPaired ? "No Apple Watch is paired with this iPhone." : "Your watch may not have AgentOverwatch, or has an older version. In the Watch app on this iPhone: My Watch → AgentOverwatch (install or update it).",
                            systemImage: "applewatch.slash"
                        )
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                    }
                }
                Section {
                    Text("Everything else happens on the watch: threads, approvals and replies. This app carries pairing codes to it and shows what it's paired with.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .navigationTitle("AgentOverwatch")
        }
        .tint(beacon)
    }

    @ViewBuilder private var steps: some View {
        VStack(alignment: .leading, spacing: 10) {
            step(1, "Set up the bridge on your Mac. It needs Node.js and a free Tailscale account.")
            NavigationLink {
                SetupGuideView()
            } label: {
                Label("Set up your Mac", systemImage: "laptopcomputer")
                    .font(.body.weight(.semibold))
            }
            .padding(.leading, 26)
            step(2, "On your Mac, run `overwatch pair`. Point this iPhone's **Camera** at the QR code it shows, and tap **Open in AgentOverwatch**.")
            step(3, "Keep AgentOverwatch open on your watch. It pairs on its own.")
        }
    }

    private func macRow(_ mac: PairedMac) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Circle()
                .fill(mac.problem == nil ? Color.green : Color.red)
                .frame(width: 9, height: 9)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(mac.name).font(.body.weight(.semibold))
                Text(mac.address).font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1)
                Text(detail(mac)).font(.caption).foregroundStyle(mac.problem == nil ? Color.secondary : Color.red)
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }

    private func detail(_ mac: PairedMac) -> String {
        if let problem = mac.problem { return problem }
        var parts: [String] = []
        if mac.waiting > 0 { parts.append("\(mac.waiting) waiting on you") }
        if mac.working > 0 { parts.append("\(mac.working) working") }
        if parts.isEmpty { parts.append("Connected") }
        if let seen = mac.lastSeen { parts.append(seen.formatted(.relative(presentation: .named))) }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder private var statusSection: some View {
        switch link.status {
        case .idle:
            EmptyView()
        case let .sending(name):
            Section { Label("Sending to your watch (\(name))…", systemImage: "applewatch.radiowaves.left.and.right") }
        case let .sent(name):
            Section { Label("Sent. Your watch is pairing with \(name).", systemImage: "checkmark.circle.fill").foregroundStyle(.green) }
        case let .queued(name):
            Section {
                Label("Open AgentOverwatch on your watch to finish pairing with \(name).", systemImage: "applewatch")
                    .foregroundStyle(beacon)
            } footer: {
                Text("The code works for 5 minutes. If it runs out, run `overwatch pair` again.")
            }
        case let .failed(message):
            Section { Label(message, systemImage: "exclamationmark.triangle.fill").foregroundStyle(.red) }
        }
    }

    private func step(_ n: Int, _ text: LocalizedStringKey) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("\(n).").monospacedDigit().foregroundStyle(.secondary)
            Text(text)
        }
    }
}
