import SwiftUI
import WatchConnectivity

/// The iPhone app: a scanner for `overwatch pair`'s QR code (in the app, or through the
/// Camera app, which opens agentoverwatch://pair links here), handing the address and code to the watch.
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

/// A scanned code on its way to becoming a pairing.
struct PairingAttempt {
    enum Phase: Equatable {
        case sending
        /// Queued: the watch picks it up the next time the app opens there.
        case waitingForWatch
        case pairing
        /// The watch got the code, but hasn't said how it went.
        case unconfirmed
        case paired
        case failed(String)
    }

    /// nil when what was scanned isn't a pairing code.
    let link: PairingLink?
    var phase: Phase

    var name: String {
        guard let link else { return "your Mac" }
        return link.name.isEmpty ? link.host : link.name
    }

    var isFinished: Bool {
        switch phase {
        case .paired, .failed: true
        default: false
        }
    }
}

/// Talks to the watch app over WatchConnectivity.
@Observable
final class WatchLink: NSObject, WCSessionDelegate {
    private(set) var attempt: PairingAttempt?
    /// Whether the pairing sheet is up. Closing it doesn't stop the pairing.
    var showsAttempt = false
    var showsScanner = false
    /// A link that came in while the scanner was up: opened once it has closed.
    private var scanned: URL?
    var watchPaired = false
    var watchAppInstalled = false
    /// The Macs the watch is paired with, from its last update (nil until it has sent one).
    var macs: [PairedMac]?
    /// The version of the watch app, as of its last update.
    var watchVersion: String?
    /// A link opened before the session finished activating (e.g. the app was launched by it).
    private var pending: PairingLink?
    /// Gives up on the current phase when nothing is heard.
    @ObservationIgnored private var timeout: Task<Void, Never>?

    override init() {
        super.init()
        if WCSession.isSupported() {
            WCSession.default.delegate = self
            WCSession.default.activate()
        }
    }

    @MainActor func open(_ url: URL) {
        // One sheet at a time.
        if showsScanner {
            scanned = url
            showsScanner = false
            return
        }
        showsAttempt = true
        guard let link = PairingLink(url: url) else {
            timeout?.cancel()
            attempt = PairingAttempt(link: nil, phase: .failed("That isn't a pairing code from `overwatch pair`."))
            return
        }
        send(link)
    }

    @MainActor func scannerClosed() {
        guard let url = scanned else { return }
        scanned = nil
        open(url)
    }

    @MainActor func retry() {
        if let link = attempt?.link { send(link) }
    }

    /// The sheet closed: a finished attempt is done with, one still going stays in the list.
    @MainActor func sheetClosed() {
        if attempt?.isFinished == true { attempt = nil }
    }

    @MainActor private func send(_ link: PairingLink) {
        timeout?.cancel()
        attempt = PairingAttempt(link: link, phase: .sending)
        let session = WCSession.default
        guard WCSession.isSupported() else {
            setPhase(.failed("This iPhone can't talk to an Apple Watch."), for: link.code)
            return
        }
        guard session.activationState == .activated else {
            // Opening the link launched the app: send once the watch connection is up.
            pending = link
            if session.activationState == .notActivated { session.activate() }
            return
        }
        guard session.isPaired else {
            setPhase(.failed("No Apple Watch is paired with this iPhone."), for: link.code)
            return
        }
        // Not gated on isWatchAppInstalled: it can lag behind (right after an update, say).
        // A real failure comes back in didFinish userInfoTransfer.
        guard session.isReachable else {
            queue(link)
            return
        }
        message(link)
    }

    /// Straight to the open watch app.
    @MainActor private func message(_ link: PairingLink) {
        WCSession.default.sendMessage(link.message, replyHandler: { reply in
            let accepted = reply["ok"] as? Bool == true
            Task { @MainActor in
                self.setPhase(accepted ? .pairing : .failed("Your watch couldn't use this code."), for: link.code)
            }
        }, errorHandler: { _ in
            // Not reachable after all: queue it for when the watch app opens.
            Task { @MainActor in self.queue(link) }
        })
    }

    @MainActor private func queue(_ link: PairingLink) {
        // Already queued, and a message since then didn't get through.
        guard attempt?.phase != .waitingForWatch else { return }
        WCSession.default.transferUserInfo(link.message)
        setPhase(.waitingForWatch, for: link.code)
    }

    /// Moves the current attempt along, unless this is about another code or arrived out of order.
    @MainActor private func setPhase(_ phase: PairingAttempt.Phase, for code: String) {
        guard let current = attempt, current.link?.code == code, current.phase != phase, current.phase != .paired else { return }
        // The watch's answer can overtake "it's pairing now". Only an answer changes a finished attempt.
        switch phase {
        case .sending, .waitingForWatch, .unconfirmed: if current.isFinished || (phase == .waitingForWatch && current.phase == .pairing) { return }
        case .pairing: if current.isFinished { return }
        case .paired, .failed: break
        }
        attempt?.phase = phase
        timeout?.cancel()
        switch phase {
        case .waitingForWatch:
            giveUp(after: .seconds(5 * 60), on: phase, for: code, with: .failed("The code ran out."))
        case .pairing:
            // The watch keeps trying an address that doesn't answer for up to about 2 minutes.
            giveUp(after: .seconds(125), on: phase, for: code, with: .unconfirmed)
        default: break
        }
    }

    @MainActor private func giveUp(after time: Duration, on phase: PairingAttempt.Phase, for code: String, with next: PairingAttempt.Phase) {
        timeout = Task { @MainActor in
            try? await Task.sleep(for: time)
            guard !Task.isCancelled, self.attempt?.phase == phase else { return }
            self.setPhase(next, for: code)
        }
    }

    private func received(_ message: [String: Any]) {
        guard let update = PairingUpdate(message: message) else { return }
        let phase: PairingAttempt.Phase = switch update.state {
        case .pairing: .pairing
        case .paired: .paired
        case let .failed(reason): .failed(reason.isEmpty ? "Your watch couldn't pair." : reason)
        }
        Task { @MainActor in self.setPhase(phase, for: update.code) }
    }

    // MARK: WCSessionDelegate

    func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        let paired = session.isPaired, installed = session.isWatchAppInstalled
        let macs = PairedMac.from(context: session.receivedApplicationContext)
        let version = AppVersion.watch(from: session.receivedApplicationContext)
        Task { @MainActor in
            self.watchPaired = paired
            self.watchAppInstalled = installed
            if let macs { self.macs = macs }
            if let version { self.watchVersion = version }
            if let pending = self.pending {
                self.pending = nil
                if state == .activated {
                    self.send(pending)
                } else {
                    self.setPhase(.failed("Couldn't connect to your Apple Watch. Is it paired with this iPhone?"), for: pending.code)
                }
            }
        }
    }

    /// A queued hand-off that couldn't be delivered (e.g. the watch app is missing or out of date).
    func session(_ session: WCSession, didFinish transfer: WCSessionUserInfoTransfer, error: Error?) {
        guard let error, let code = transfer.userInfo["code"] as? String else { return }
        let message = (error as? WCError)?.code == .watchAppNotInstalled
            ? "AgentOverwatch isn't on your watch, or it's an older version. Update it, then scan again."
            : "Couldn't send it to your watch: \(error.localizedDescription)"
        Task { @MainActor in self.setPhase(.failed(message), for: code) }
    }

    func session(_ session: WCSession, didReceiveApplicationContext context: [String: Any]) {
        guard let macs = PairedMac.from(context: context) else { return }
        let version = AppVersion.watch(from: context)
        Task { @MainActor in
            self.macs = macs
            self.watchVersion = version
        }
    }

    func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        received(message)
    }

    func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        received(userInfo)
    }

    /// The watch app opened: hand it the code now, as the queued copy can take a while.
    /// The watch ignores whichever comes second.
    func sessionReachabilityDidChange(_ session: WCSession) {
        guard session.isReachable else { return }
        Task { @MainActor in
            if let attempt = self.attempt, attempt.phase == .waitingForWatch, let link = attempt.link { self.message(link) }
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

    var body: some View {
        @Bindable var link = link
        NavigationStack {
            List {
                attemptSection
                let macs = link.macs ?? []
                if macs.isEmpty {
                    Section {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("Pair your watch with your Mac").font(.title2.weight(.semibold))
                            steps
                        }
                        .padding(.vertical, 6)
                    }
                } else {
                    Section {
                        ForEach(macs) { macRow($0) }
                    } header: {
                        Text("Paired with your watch")
                    } footer: {
                        Text("As of the last time AgentOverwatch was open on your watch.")
                    }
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
                Section {
                    LabeledContent("iPhone app", value: AppVersion.current)
                    LabeledContent("Watch app", value: link.watchVersion ?? "Open it on your watch")
                } header: {
                    Text("Version")
                }
                .font(.footnote)
                .textSelection(.enabled)
            }
            .navigationTitle("AgentOverwatch")
        }
        .tint(.beacon)
        .sheet(isPresented: $link.showsScanner, onDismiss: link.scannerClosed) {
            ScannerSheet().environment(link).tint(.beacon)
        }
        .sheet(isPresented: $link.showsAttempt, onDismiss: link.sheetClosed) {
            PairingSheet().environment(link).tint(.beacon)
        }
    }

    /// A pairing whose sheet was closed before it finished.
    @ViewBuilder private var attemptSection: some View {
        if let attempt = link.attempt, !link.showsAttempt {
            Section {
                Button { link.showsAttempt = true } label: {
                    HStack(spacing: 10) {
                        if attempt.isFinished {
                            Image(systemName: attempt.phase == .paired ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                                .foregroundStyle(attempt.phase == .paired ? .green : .red)
                        } else {
                            ProgressView()
                        }
                        Text(PairingSheet.title(attempt)).foregroundStyle(Color.primary)
                    }
                }
            }
        }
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
            step(2, "Open AgentOverwatch on your watch.")
            step(3, "On your Mac, run `overwatch pair`, then scan the QR code it shows. Your watch pairs on its own.")
            Button { link.showsScanner = true } label: {
                HStack(spacing: 8) {
                    Image(systemName: "qrcode.viewfinder")
                    Text("Scan Code")
                }
                .font(.body.weight(.semibold))
                .foregroundStyle(.black)
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .padding(.top, 4)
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

    private func step(_ n: Int, _ text: LocalizedStringKey) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("\(n).").monospacedDigit().foregroundStyle(.secondary)
            Text(text)
        }
    }
}

extension Color {
    static let beacon = Color(red: 1, green: 0.698, blue: 0.247)
}
