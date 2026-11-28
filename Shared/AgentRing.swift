import SwiftUI
import WidgetKit

/// The app's mark, live (shared by the app and the watch-face complication): you at the center, one gap in the ring per active
/// agent with that agent's dot sitting in it. Agents waiting on you are amber;
/// ones blocked on an approval also ping. With no agents it's a closed ring.
struct AgentRing: View {
    struct Agent: Identifiable, Hashable, Codable {
        enum State: String, Codable { case working, yourTurn, needsInput }
        let id: String
        let state: State
    }

    let agents: [Agent]
    /// Pulse the pings (off in complications, which can't animate).
    var animated = true
    /// Cut the ring out around pings with black, as in the app icon. Only right on a black background.
    var knockout = true
    /// More than this many agents are drawn as this many (the ring gets crowded).
    static let maxShown = 8

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// Agents that need you first, so they sit at the top right like the icon's.
    private var shown: [Agent] {
        let order: (Agent.State) -> Int = { $0 == .needsInput ? 0 : $0 == .yourTurn ? 1 : 2 }
        return Array(agents.sorted { order($0.state) < order($1.state) }.prefix(Self.maxShown))
    }

    var body: some View {
        GeometryReader { geo in
            let side = min(geo.size.width, geo.size.height)
            let u = side / 120 // same units as design/app-icon.svg
            let c = CGPoint(x: geo.size.width / 2, y: geo.size.height / 2)
            let r = 40 * u
            let stroke = 9 * u
            let agents = shown
            let n = agents.count
            let step = n == 0 ? 360 : 360 / Double(n)
            // Half-width of each gap, in degrees: room for the dot, the round cap and a margin.
            let off = min(23, step * 0.4)
            let dotR = max(3.5 * u, min(7.5 * u, off * .pi / 180 * r - stroke / 2 - 2.5 * u))
            let start = 30.0

            ZStack {
                if n == 0 {
                    Circle().stroke(Theme.signal, lineWidth: stroke).frame(width: 2 * r, height: 2 * r).position(c)
                } else {
                    ForEach(0 ..< n, id: \.self) { i in
                        let gap = start + Double(i) * step
                        arc(center: c, radius: r, from: gap + off, to: gap + step - off)
                            .stroke(Theme.signal, style: StrokeStyle(lineWidth: stroke, lineCap: .round))
                    }
                    ForEach(Array(agents.enumerated()), id: \.element.id) { i, agent in
                        let p = point(c, r, start + Double(i) * step)
                        if agent.state == .needsInput {
                            if knockout {
                                // Knock the ring out around the ping, as in the app icon.
                                Circle().fill(.black).frame(width: 37 * u, height: 37 * u).position(p)
                            }
                            PingRing(lineWidth: 3 * u, animated: animated && !reduceMotion)
                                .widgetAccentable()
                                .frame(width: 28 * u, height: 28 * u)
                                .position(p)
                        }
                        Circle()
                            .fill(agent.state == .working ? Theme.ink : Theme.beacon)
                            .frame(width: 2 * dotR, height: 2 * dotR)
                            .position(p)
                            .widgetAccentable(agent.state != .working)
                    }
                }
                Circle().fill(Theme.ink).frame(width: 18 * u, height: 18 * u).position(c)
            }
        }
        .aspectRatio(1, contentMode: .fit)
        .accessibilityElement()
        .accessibilityLabel(accessibilityText)
    }

    private var accessibilityText: String {
        if agents.isEmpty { return "No active agents" }
        let waiting = agents.filter { $0.state != .working }.count
        return "\(agents.count) active agent\(agents.count == 1 ? "" : "s")" + (waiting > 0 ? ", \(waiting) waiting on you" : "")
    }

    /// Angles in degrees, clockwise from 12 o'clock.
    private func point(_ c: CGPoint, _ r: CGFloat, _ deg: Double) -> CGPoint {
        let t = deg * .pi / 180
        return CGPoint(x: c.x + r * sin(t), y: c.y - r * cos(t))
    }

    private func arc(center: CGPoint, radius: CGFloat, from: Double, to: Double) -> Path {
        Path { p in
            p.addArc(center: center, radius: radius, startAngle: .degrees(from - 90), endAngle: .degrees(to - 90), clockwise: false)
        }
    }
}

/// The pulse around an agent that's waiting for an approval. Each one starts its
/// own animation when it appears (agents come and go after the ring is on screen).
private struct PingRing: View {
    let lineWidth: CGFloat
    let animated: Bool
    @State private var expanded = false

    var body: some View {
        Circle()
            .stroke(Theme.beacon, lineWidth: lineWidth)
            .scaleEffect(animated ? (expanded ? 1.5 : 0.7) : 1)
            .opacity(animated ? (expanded ? 0 : 1) : 1)
            .onAppear {
                guard animated else { return }
                withAnimation(.easeOut(duration: 1.6).repeatForever(autoreverses: false)) { expanded = true }
            }
    }
}

#Preview {
    HStack {
        AgentRing(agents: [])
        AgentRing(agents: [.init(id: "a", state: .needsInput), .init(id: "b", state: .working), .init(id: "c", state: .working)])
        AgentRing(agents: (0 ..< 5).map { .init(id: "\($0)", state: $0 == 1 ? .yourTurn : .working) })
    }
    .padding()
}
