import SwiftUI
import WidgetKit

/// Watch-face complications: the agent ring, with one gap per active agent and
/// amber dots for the ones waiting on you. Data comes from the app (see
/// AgentSnapshot); the app reloads this timeline whenever agent states change.
@main
struct OverwatchWidgets: WidgetBundle {
    var body: some Widget {
        AgentRingWidget()
    }
}

struct AgentRingWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: AgentSnapshot.widgetKind, provider: Provider()) { entry in
            AgentRingComplication(snapshot: entry.snapshot)
                .containerBackground(.clear, for: .widget)
        }
        .configurationDisplayName("Agents")
        .description("Your active agents. Amber ones are waiting on you.")
        .supportedFamilies([.accessoryCircular, .accessoryCorner, .accessoryRectangular, .accessoryInline])
    }
}

struct Entry: TimelineEntry {
    let date: Date
    let snapshot: AgentSnapshot

    /// Smart Stack: rise to the top when an agent is waiting on you, sink when nothing's running.
    var relevance: TimelineEntryRelevance? {
        if snapshot.waitingCount > 0 { return TimelineEntryRelevance(score: 100) }
        return TimelineEntryRelevance(score: snapshot.agents.isEmpty ? 0 : 10)
    }
}

struct Provider: TimelineProvider {
    static let sample = AgentSnapshot(
        agents: [
            .init(id: "a", state: .needsInput),
            .init(id: "b", state: .working),
            .init(id: "c", state: .working),
        ],
        updatedAt: .now
    )

    func placeholder(in context: Context) -> Entry {
        Entry(date: .now, snapshot: Self.sample)
    }

    func getSnapshot(in context: Context, completion: @escaping (Entry) -> Void) {
        completion(Entry(date: .now, snapshot: context.isPreview ? Self.sample : current))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<Entry>) -> Void) {
        // No schedule: the app reloads the timeline when something changes.
        completion(Timeline(entries: [Entry(date: .now, snapshot: current)], policy: .never))
    }

    private var current: AgentSnapshot {
        AgentSnapshot.load() ?? AgentSnapshot(agents: [], updatedAt: .now)
    }
}

struct AgentRingComplication: View {
    let snapshot: AgentSnapshot
    @Environment(\.widgetFamily) private var family

    private var ring: some View {
        AgentRing(agents: snapshot.agents, animated: false, knockout: false)
    }

    var body: some View {
        switch family {
        case .accessoryCircular:
            ring.padding(1)
        case .accessoryCorner:
            ring
                .widgetLabel(snapshot.waitingCount > 0 ? snapshot.detail : snapshot.headline)
        case .accessoryRectangular:
            HStack(spacing: 8) {
                ring.frame(width: 44, height: 44)
                VStack(alignment: .leading, spacing: 0) {
                    Text(snapshot.headline).font(.headline).widgetAccentable()
                    Text(snapshot.detail)
                        .font(.caption)
                        .foregroundStyle(snapshot.waitingCount > 0 ? Theme.beacon : .secondary)
                }
                Spacer(minLength: 0)
            }
        default: // .accessoryInline
            Text(snapshot.waitingCount > 0 ? snapshot.detail : snapshot.headline)
        }
    }
}

#Preview(as: .accessoryRectangular) {
    AgentRingWidget()
} timeline: {
    Entry(date: .now, snapshot: Provider.sample)
    Entry(date: .now, snapshot: AgentSnapshot(agents: [], updatedAt: .now))
}
