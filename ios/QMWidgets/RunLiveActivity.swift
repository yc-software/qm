import ActivityKit
import SwiftUI
import WidgetKit

@main
struct QMWidgets: WidgetBundle {
  var body: some Widget { RunLiveActivity() }
}

struct RunLiveActivity: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: RunActivityAttributes.self) { context in
      HStack(spacing: 12) {
        RunGlyph(state: context.state).font(.title2)
        RunStep(context: context)
        Spacer(minLength: 0)
      }
      .padding()
      .widgetURL(context.attributes.url)
    } dynamicIsland: { context in
      DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          RunGlyph(state: context.state).font(.title2).padding(.leading, 4)
        }
        DynamicIslandExpandedRegion(.center) { RunStep(context: context) }
      } compactLeading: {
        RunGlyph(state: context.state)
      } compactTrailing: {
        Text(context.state.phase.short).font(.caption).foregroundStyle(context.state.phase.tint)
      } minimal: {
        RunGlyph(state: context.state)
      }
      .widgetURL(context.attributes.url)
    }
  }
}

private struct RunStep: View {
  let context: ActivityViewContext<RunActivityAttributes>

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(context.attributes.title.isEmpty ? "QM" : context.attributes.title)
        .font(.footnote)
        .foregroundStyle(.secondary)
        .lineLimit(1)
      Text(context.state.label)
        .font(.headline)
        .lineLimit(2)
        .contentTransition(.opacity)
    }
  }
}

private struct RunGlyph: View {
  let state: RunActivityAttributes.ContentState

  var body: some View {
    Image(systemName: state.symbol)
      .foregroundStyle(state.phase.tint)
      .symbolEffect(.pulse, isActive: state.phase == .working)
      .accessibilityHidden(true)
  }
}

extension RunActivityAttributes.ContentState.Phase {
  fileprivate var tint: Color {
    switch self {
    case .working: .primary
    case .approval: .orange
    case .done: .green
    }
  }

  fileprivate var short: String {
    switch self {
    case .working: "Working"
    case .approval: "Approve"
    case .done: "Done"
    }
  }
}
