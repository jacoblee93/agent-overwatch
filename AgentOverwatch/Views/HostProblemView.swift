import SwiftUI

/// A warning card for a host that can't be reached or no longer trusts this
/// watch, with numbered steps to fix it.
struct HostProblemView: View {
    let host: Host
    let problem: HostProblem
    let lastUpdated: Date?
    var showsHostsLink = true

    @Environment(AppModel.self) private var model
    @State private var retrying = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(problem.title, systemImage: problem.symbol)
                .font(.headline)
                .foregroundStyle(problem.needsRepair ? Theme.halt : Theme.beacon)
            Text(host.name).font(.caption2).foregroundStyle(.secondary)
            if let lastUpdated {
                Text("Data below is from \(lastUpdated, style: .relative) ago.")
                    .font(.caption2).foregroundStyle(.secondary)
            }
            ForEach(Array(problem.fixSteps(hostName: host.name).enumerated()), id: \.offset) { i, step in
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text("\(i + 1).").font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                    Text(markdown(step)).font(.caption2)
                }
            }
            HStack {
                Button {
                    Task {
                        retrying = true
                        await model.refresh(host.id)
                        retrying = false
                    }
                } label: {
                    if retrying { ProgressView() } else { Label("Retry", systemImage: "arrow.clockwise") }
                }
                .disabled(retrying)
                if problem.needsRepair && host.auth == .mtls {
                    NavigationLink(value: Route.repairHost(host.id)) { Label("Pair again", systemImage: "link") }
                } else if showsHostsLink && problem.needsRepair {
                    NavigationLink(value: Route.hosts) { Label("Hosts", systemImage: "network") }
                }
            }
            .font(.footnote)
        }
        .padding(.vertical, 2)
    }

    private func markdown(_ s: String) -> AttributedString {
        (try? AttributedString(markdown: s)) ?? AttributedString(s)
    }
}
