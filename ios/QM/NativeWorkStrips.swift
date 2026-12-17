import SwiftUI

extension Duration {
  var elapsedText: String {
    let units: Set<Duration.UnitsFormatStyle.Unit> =
      components.seconds < 3600 ? [.minutes, .seconds] : [.hours, .minutes]
    return formatted(.units(allowed: units, width: .narrow, fractionalPart: .hide(rounded: .down)))
  }
}

extension Conversation.Goal {
  func recordedWork(in entries: [Item], excluding live: Double?) -> Double? {
    guard let createdAt else { return nil }
    var spans: [Double: Double] = [:]
    for entry in entries {
      guard case .number(let from) = entry.details?["workStartedAt"],
        case .number(let to) = entry.details?["workFinishedAt"]
      else { continue }
      let start = NSDecimalNumber(decimal: from).doubleValue
      spans[start] = max(spans[start] ?? 0, NSDecimalNumber(decimal: to).doubleValue)
    }
    if let live { spans[live] = nil }
    return spans.reduce(0) { total, span in
      total + max(0, span.value - max(span.key, createdAt)) / 1000
    }
  }
}

@MainActor @Observable
final class WorkStripsModel {
  let swarm: SwarmModel
  private(set) var background: NativeBackground?
  private let client: APIClient
  private let sessionID: String

  init(client: APIClient, sessionID: String) {
    self.client = client
    self.sessionID = sessionID
    swarm = SwarmModel(client: client, sessionID: sessionID)
  }

  func refresh() async {
    do {
      let loaded: NativeBackground = try await client.fetch(
        "api/sessions/\(sessionID.apiComponent)/background")
      background = loaded
    } catch {
      Log.background.failure("Background work load", error)
    }
    await swarm.load()
    while swarm.view?.running == true {
      do { try await Task.sleep(for: .seconds(4)) } catch { return }
      await swarm.load()
    }
  }
}

struct NativeWorkStrips: View {
  let chat: ChatModel
  let work: WorkStripsModel
  let openWorkers: () -> Void

  var body: some View {
    if let view = work.swarm.view {
      Button(action: openWorkers) {
        strip(view.summary, systemImage: "person.3")
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("swarmStrip")
    }
    if let background = work.background, let label = background.label {
      NavigationLink {
        NativeBackgroundView(client: chat.client, conversation: chat.conversation)
      } label: {
        strip(label, systemImage: background.jobs.isEmpty ? "waveform.path" : "gearshape")
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("backgroundStrip")
    }
    if let goal = chat.goal, goal.isOpen {
      goalStrip(goal)
    }
  }

  private func worked(_ seconds: Double, floor: String?) -> some View {
    Text(
      ([Duration.seconds(seconds).elapsedText + " worked"]
        + [floor.map { "\($0) floor" }]
        .compactMap { $0 }).joined(separator: " · ")
    )
    .font(.caption).foregroundStyle(.secondary)
  }

  private func strip(_ text: String, systemImage: String) -> some View {
    HStack(spacing: 8) {
      Image(systemName: systemImage).accessibilityHidden(true)
      Text(text).lineLimit(1)
      Spacer(minLength: 0)
      Image(systemName: "chevron.right").font(.caption2.weight(.semibold))
    }
    .font(.footnote).foregroundStyle(.secondary)
    .padding(.horizontal, 12).frame(minHeight: 44)
    .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 12))
    .contentShape(Rectangle())
    .padding(.bottom, 10)
  }

  private func goalStrip(_ goal: Conversation.Goal) -> some View {
    let live = chat.activeRunStartedAt
    let recorded = goal.recordedWork(
      in: chat.transcriptEntries + chat.liveActivity, excluding: live)
    return HStack(spacing: 10) {
      if chat.conversation.canReply, chat.activeRunID == nil {
        Button {
          Task { await chat.resumeGoal() }
        } label: {
          Image(systemName: "play.fill").font(.footnote).frame(width: 44, height: 44)
        }
        .accessibilityLabel("Resume goal")
        .disabled(
          chat.resumingGoal || chat.cancellingGoal || chat.sending || !chat.draft.isEmpty)
      } else {
        Image(systemName: goal.paused ? "pause.circle" : "target").font(.footnote)
      }
      VStack(alignment: .leading, spacing: 2) {
        Text(goal.paused ? "Goal paused" : chat.activeRunID == nil ? "Goal" : "Pursuing goal")
          .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
        Text(goal.objective).font(.footnote).lineLimit(1)
        if let recorded, let createdAt = goal.createdAt {
          if let live {
            TimelineView(.periodic(from: .now, by: 1)) { context in
              worked(
                recorded + max(0, context.date.timeIntervalSince1970 - max(live, createdAt) / 1000),
                floor: goal.floor)
            }
          } else {
            worked(recorded, floor: goal.floor)
          }
        }
      }
      Spacer(minLength: 0)
      if chat.conversation.canReply {
        Button {
          Task { await chat.cancelGoal() }
        } label: {
          NativeActionLabel(
            title: "Cancel goal", busyTitle: "Cancelling…", busy: chat.cancellingGoal
          ).font(.footnote)
        }
        .disabled(chat.cancellingGoal || chat.resumingGoal)
      }
    }
    .padding(.horizontal, 12).frame(minHeight: 44)
    .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 12))
    .padding(.bottom, 10)
    .accessibilityIdentifier("goalStrip")
  }
}
