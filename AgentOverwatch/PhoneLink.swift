import Foundation
import WatchConnectivity

/// Receives pairing codes from the iPhone app (which got them from `overwatch pair`'s QR code).
final class PhoneLink: NSObject, WCSessionDelegate {
    static let shared = PhoneLink()

    func activate() {
        guard WCSession.isSupported() else { return }
        WCSession.default.delegate = self
        WCSession.default.activate()
    }

    private var shared: [PairedMac]?

    /// Tell the iPhone app which Macs this watch is paired with (it shows them). Sent only on change.
    func share(_ macs: [PairedMac]) {
        guard WCSession.isSupported(), macs != shared else { return }
        let session = WCSession.default
        guard session.activationState == .activated else { return }
        do {
            try session.updateApplicationContext(PairedMac.context(macs))
            shared = macs
        } catch {
            // Usually: not paired with an iPhone, or the companion app isn't installed.
            storageLog.notice("Couldn't share the paired Macs with the iPhone: \(error, privacy: .public)")
        }
    }

    /// Tell the iPhone app how pairing with its code is going, so it can show it.
    func report(_ update: PairingUpdate) {
        guard WCSession.isSupported() else { return }
        let session = WCSession.default
        guard session.activationState == .activated else { return }
        guard session.isReachable else {
            session.transferUserInfo(update.message)
            return
        }
        session.sendMessage(update.message, replyHandler: nil) { _ in
            session.transferUserInfo(update.message)
        }
    }

    private func received(_ message: [String: Any]) {
        guard let link = PairingLink(message: message) else { return }
        Task { @MainActor in await AppModel.shared.pairFromPhone(link) }
    }

    // MARK: WCSessionDelegate

    func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState, error: Error?) {
        guard state == .activated else { return }
        Task { @MainActor in AppModel.shared.sharePairedMacs() }
    }

    /// The watch app is open: pair right away.
    func session(_ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
        replyHandler(["ok": PairingLink(message: message) != nil])
        received(message)
    }

    /// Queued while the watch app was closed: delivered when it opens.
    func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        received(userInfo)
    }
}
