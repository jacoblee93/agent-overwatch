import AVFoundation
import SwiftUI
import VisionKit

/// Scans the QR code `overwatch pair` shows. Frames are read on the phone and never kept.
/// Any QR code that isn't a pairing link is ignored.
struct ScannerSheet: View {
    @Environment(WatchLink.self) private var link
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase

    private enum Camera { case asking, ready, denied, unavailable }

    @State private var camera = Camera.asking
    @State private var sawOtherCode = false

    var body: some View {
        NavigationStack {
            Group {
                switch camera {
                case .asking:
                    ProgressView()
                case .ready:
                    CodeScanner(found: found, failed: { camera = .unavailable })
                        .ignoresSafeArea(edges: .bottom)
                        .overlay(alignment: .bottom) { hint }
                case .denied:
                    ContentUnavailableView {
                        Label("No camera access", systemImage: "camera.fill")
                    } description: {
                        Text("Allow the camera in Settings, or scan the code with the iPhone's Camera app instead.")
                    } actions: {
                        Button {
                            if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                        } label: {
                            Text("Open Settings").foregroundStyle(.black)
                        }
                        .buttonStyle(.borderedProminent)
                    }
                case .unavailable:
                    ContentUnavailableView(
                        "Can't scan here",
                        systemImage: "qrcode.viewfinder",
                        description: Text("Scan the code with the iPhone's Camera app, then tap **Open in AgentOverwatch**.")
                    )
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .navigationTitle("Scan Code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
        // Again on return: the camera may have been allowed in Settings, or freed by a call ending.
        .task(id: scenePhase) {
            if scenePhase == .active { await checkCamera() }
        }
    }

    private var hint: some View {
        Text(sawOtherCode ? "That isn't a pairing code. Run `overwatch pair` on your Mac to get one." : "Point at the QR code from `overwatch pair`.")
            .font(.subheadline)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(.regularMaterial, in: .rect(cornerRadius: 14))
            .padding(24)
    }

    private func checkCamera() async {
        guard DataScannerViewController.isSupported else {
            camera = .unavailable
            return
        }
        guard await AVCaptureDevice.requestAccess(for: .video) else {
            camera = .denied
            return
        }
        camera = DataScannerViewController.isAvailable ? .ready : .unavailable
    }

    private func found(_ text: String) {
        guard let url = URL(string: text), PairingLink(url: url) != nil else {
            sawOtherCode = true
            return
        }
        link.open(url)
    }
}

private struct CodeScanner: UIViewControllerRepresentable {
    let found: @MainActor (String) -> Void
    let failed: @MainActor () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(found: found, failed: failed) }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .balanced,
            isHighlightingEnabled: true
        )
        scanner.delegate = context.coordinator
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {
        guard !scanner.isScanning else { return }
        do {
            try scanner.startScanning()
        } catch {
            Task { @MainActor in failed() }
        }
    }

    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
        scanner.stopScanning()
    }

    @MainActor final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        private let found: @MainActor (String) -> Void
        private let failed: @MainActor () -> Void

        init(found: @escaping @MainActor (String) -> Void, failed: @escaping @MainActor () -> Void) {
            self.found = found
            self.failed = failed
        }

        func dataScanner(_ scanner: DataScannerViewController, didAdd added: [RecognizedItem], allItems: [RecognizedItem]) {
            read(added)
        }

        /// A code first seen blurry can get its text later.
        func dataScanner(_ scanner: DataScannerViewController, didUpdate updated: [RecognizedItem], allItems: [RecognizedItem]) {
            read(updated)
        }

        func dataScanner(_ scanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
            failed()
        }

        private func read(_ items: [RecognizedItem]) {
            for case let .barcode(code) in items {
                if let text = code.payloadStringValue { found(text) }
            }
        }
    }
}
