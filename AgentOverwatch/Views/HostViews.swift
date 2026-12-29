import SwiftUI
import WatchKit

struct HostsView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        List {
            ForEach(model.hosts) { host in
                let state = model.states[host.id]
                VStack(alignment: .leading, spacing: 2) {
                    HStack {
                        Circle()
                            .fill(state?.problem == nil && state?.overview != nil ? Theme.ok : Theme.halt)
                            .frame(width: 8, height: 8)
                        Text(host.name).font(.headline)
                    }
                    Label(host.baseURL.host() ?? host.baseURL.absoluteString,
                          systemImage: host.auth == .mtls ? "lock.shield" : "key")
                        .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    if let problem = state?.problem {
                        HostProblemView(host: host, problem: problem, lastUpdated: state?.lastUpdated, showsHostsLink: false)
                    } else if let ov = state?.overview {
                        Text("\(ov.agents.count) agent\(ov.agents.count == 1 ? "" : "s") · \(ov.threads.count) thread\(ov.threads.count == 1 ? "" : "s")")
                            .font(.caption2).foregroundStyle(.secondary)
                    }
                }
                .swipeActions {
                    Button(role: .destructive) { model.removeHost(host.id) } label: {
                        Label("Remove", systemImage: "trash")
                    }
                }
            }
            NavigationLink(value: Route.addHost) {
                Label("Add host", systemImage: "plus.circle.fill")
            }
            Text("Version \(AppVersion.current)")
                .font(.caption2).foregroundStyle(.secondary)
                .listRowBackground(Color.clear)
        }
        .navigationTitle("Hosts")
    }
}

struct AddHostView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    /// Re-pair this existing host instead of adding a new one: no address to type.
    var repairing: UUID? = nil

    @State private var address = ""
    @State private var name = ""
    @State private var token = ""
    @State private var useToken = false
    @State private var busy = false
    @State private var error: String?
    /// The code this watch is showing while it waits for the host (pairing in progress).
    @State private var pairingCode: String?
    @State private var pairTask: Task<Void, Never>?

    var body: some View {
        Form {
            if let pairingCode {
                waitingForHost(pairingCode)
            } else {
                form
            }
        }
        .navigationTitle(repairing != nil ? "Pair again" : pairingCode == nil ? "Add host" : "Pair")
        .onAppear { startRepairIfNeeded() }
        .onDisappear { pairTask?.cancel() }
    }

    private func startRepairIfNeeded() {
        guard let repairing, pairTask == nil, let host = model.host(repairing) else { return }
        guard let url = Pairing.pairingURL(from: host.baseURL.host() ?? "") else {
            error = "This host's address can't be used for pairing. Remove it and add it again."
            return
        }
        startPairing(url: url, label: host.name, replacing: repairing)
    }

    @ViewBuilder private var form: some View {
        if repairing != nil {
            if let error {
                Text(error).font(.footnote).foregroundStyle(Theme.halt)
                Button("Try again") { pairTask = nil; self.error = nil; startRepairIfNeeded() }
            }
        } else {
            addForm
        }
    }

    @ViewBuilder private var addForm: some View {
        Section {
            TextField("my-mac.tailnet.ts.net", text: $address)
                .textContentType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            TextField("Name (optional)", text: $name)
        } header: {
            Text("Host address")
        } footer: {
            #if targetEnvironment(simulator)
            Text(useToken
                ? "The bridge's HTTPS address (e.g. from `tailscale serve`), or http://localhost:7878 in the simulator."
                : "Just the name is enough; `overwatch pair` on the host shows it. In the simulator: localhost.")
            #else
            Text("Just the name is enough; `overwatch pair` on the host shows it. Tip: your iPhone can type for the watch.")
            #endif
        }
        Section {
            if useToken {
                SecureField("Token", text: $token)
            }
            #if targetEnvironment(simulator)
            // Token hosts (the admin token, no client certificate) are for the simulator;
            // real watches always pair.
            Toggle("Use token instead", isOn: $useToken).font(.footnote)
            #endif
        } footer: {
            Text(useToken
                ? "From `overwatch token`. No client certificate; only use on localhost or your tailnet."
                : "Pairing gives this watch its own certificate, so it can reach the host from any network.")
        }
        Button {
            Task { await add() }
        } label: {
            Group {
                if busy { ProgressView() } else { Label(useToken ? "Connect" : "Pair", systemImage: "link") }
            }
            .font(.body.weight(.semibold))
            .foregroundStyle(Theme.onBeacon)
            .frame(maxWidth: .infinity)
        }
        .listRowBackground(Capsule().fill(Theme.beacon))
        .disabled(busy)
        if let error { Text(error).font(.footnote).foregroundStyle(Theme.halt) }
    }

    @ViewBuilder private func waitingForHost(_ code: String) -> some View {
        Section {
            VStack(spacing: 6) {
                Text("On the host, run").font(.footnote).foregroundStyle(.secondary)
                Text("overwatch pair --type").font(.system(.footnote, design: .monospaced))
                Text("and type this code:").font(.footnote).foregroundStyle(.secondary)
                Text(Pairing.formatted(code))
                    .font(.system(.title3, design: .monospaced).weight(.semibold))
                    .foregroundStyle(Theme.beacon)
                    .lineLimit(1)
                    .minimumScaleFactor(0.5)
                    .padding(.vertical, 4)
                    .accessibilityLabel(code.map(String.init).joined(separator: " "))
                HStack(spacing: 6) {
                    ProgressView().frame(width: 16, height: 16)
                    Text("Waiting for the host…").font(.caption2).foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity)
            .listRowBackground(Color.clear)
        }
        Button("Cancel", role: .cancel) {
            pairTask?.cancel()
            pairingCode = nil
            if repairing != nil { dismiss() }
        }
    }

    private func add() async {
        error = nil
        let label = name.trimmingCharacters(in: .whitespaces)
        if useToken {
            var typed = address.trimmingCharacters(in: .whitespacesAndNewlines)
            if !typed.contains("://") { typed = "https://" + typed }
            guard let url = URL(string: typed), let scheme = url.scheme, url.host() != nil else {
                error = "Enter the host's address, e.g. my-mac.tailnet.ts.net"
                return
            }
            let isLocal = ["localhost", "127.0.0.1"].contains(url.host() ?? "")
            guard scheme == "https" || (scheme == "http" && isLocal) else {
                error = "Use https:// (plain http only works for localhost)."
                return
            }
            busy = true
            defer { busy = false }
            do {
                try await model.addTokenHost(name: label, url: url, token: token.trimmingCharacters(in: .whitespacesAndNewlines))
                WKInterfaceDevice.current().play(.success)
                dismiss()
            } catch {
                self.error = error.localizedDescription
                WKInterfaceDevice.current().play(.failure)
            }
            return
        }

        guard let url = Pairing.pairingURL(from: address) else {
            error = "Enter the host's address, e.g. my-mac.tailnet.ts.net (pairing always uses https)."
            return
        }
        startPairing(url: url, label: label, replacing: nil)
    }

    private func startPairing(url: URL, label: String, replacing: UUID?) {
        let code = Pairing.makeCode()
        pairingCode = code
        pairTask = Task {
            do {
                try await model.pairHost(name: label, pairURL: url, code: code, replacing: replacing)
                WKInterfaceDevice.current().play(.success)
                dismiss()
            } catch is CancellationError {
            } catch {
                guard !Task.isCancelled else { return }
                self.error = error.localizedDescription
                pairingCode = nil
                WKInterfaceDevice.current().play(.failure)
            }
        }
    }
}
