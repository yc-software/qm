import SwiftUI

extension Conversation {
  struct Goal: Codable, Hashable {
    let objective: String
    var status: String? = nil
    var floor: String? = nil
    var activeMs: Double? = nil
    var runningSince: Double? = nil
    var paused: Bool { status == "paused" }
    var isOpen: Bool { status == nil || status == "active" || paused }

    func workedLabel(runningAt now: Date?) -> String {
      let running =
        now.flatMap { now in
          runningSince.map { max(0, now.timeIntervalSince1970 * 1000 - $0) }
        } ?? 0
      let seconds = Int((((activeMs ?? 0) + running) / 1000).rounded())
      let units: Set<Duration.UnitsFormatStyle.Unit> =
        seconds < 3600 ? [.minutes, .seconds] : [.hours, .minutes]
      let elapsed = Duration.seconds(seconds).formatted(
        .units(allowed: units, width: .narrow, fractionalPart: .hide(rounded: .down)))
      return floor.map { "\(elapsed) worked · \($0) floor" } ?? "\(elapsed) worked"
    }
  }
}

extension Conversation.Goal {
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    objective = try c.decode(String.self, forKey: .objective)
    status = try c.decodeIfPresent(String.self, forKey: .status)
    floor = c.logged(String.self, forKey: .floor)
    activeMs = try c.decodeIfPresent(Double.self, forKey: .activeMs)
    runningSince = try c.decodeIfPresent(Double.self, forKey: .runningSince)
  }
}

extension ChatModel {
  func cancelGoal() async {
    guard goal != nil, !cancellingGoal else { return }
    cancellingGoal = true
    defer { cancellingGoal = false }
    do {
      struct Outcome: Decodable {
        let cancelled: Bool?
        let error: String?
        let message: String?
      }
      let outcome: Outcome = try await client.fetch(
        "api/sessions/\(conversation.id)/goal/cancel", body: [:], accepting: [409])
      guard outcome.cancelled == true || outcome.error == "no_open_goal" else {
        throw QMError.message(outcome.message ?? "Could not cancel the goal.")
      }
      goal = nil
      error = nil
    } catch { self.error = error.localizedDescription }
  }

  func resumeGoal() async {
    guard goal != nil, !resumingGoal, !cancellingGoal, activeRunID == nil, !sending, !uploading
    else { return }
    resumingGoal = true
    defer { resumingGoal = false }
    do {
      struct Outcome: Decodable {
        let resumed: Bool?
        let message: String?
      }
      let outcome: Outcome = try await client.fetch(
        "api/sessions/\(conversation.id)/goal/resume", body: [:], accepting: [409])
      guard outcome.resumed == true else {
        throw QMError.message(outcome.message ?? "Could not resume the goal.")
      }
      goal?.status = "active"
      await send("Continue the goal.")
    } catch { self.error = error.localizedDescription }
  }
}

struct GoalStrip: View {
  let model: ChatModel
  let goal: Conversation.Goal

  var body: some View {
    let streaming = model.activeRunID != nil
    HStack(spacing: 10) {
      if model.conversation.canReply, !streaming {
        Button {
          Task { await model.resumeGoal() }
        } label: {
          Image(systemName: "play.fill").font(.footnote)
            .frame(width: 32, height: 44).contentShape(Rectangle())
        }
        .accessibilityLabel("Resume goal")
        .disabled(
          model.resumingGoal || model.cancellingGoal || model.sending || model.uploading)
      } else {
        Image(systemName: goal.paused ? "pause" : "target").font(.footnote)
      }
      VStack(alignment: .leading, spacing: 2) {
        Text(goal.paused ? "Goal paused" : streaming ? "Pursuing goal" : "Goal")
          .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
        Text(goal.objective).font(.footnote).lineLimit(1)
        TimelineView(.periodic(from: .now, by: 1)) { context in
          Text(goal.workedLabel(runningAt: streaming ? context.date : nil))
            .font(.caption2).foregroundStyle(.secondary).monospacedDigit()
        }
      }
      Spacer(minLength: 0)
      if model.conversation.canReply {
        Button {
          Task { await model.cancelGoal() }
        } label: {
          Image(systemName: "xmark").font(.footnote)
            .frame(width: 32, height: 44).contentShape(Rectangle())
        }
        .accessibilityLabel(model.cancellingGoal ? "Cancelling goal" : "Cancel goal")
        .disabled(model.cancellingGoal || model.resumingGoal)
      }
    }
    .buttonStyle(.plain)
    .padding(.horizontal, 12).frame(minHeight: 44)
    .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 12))
    .padding(.bottom, 10)
    .accessibilityIdentifier("goalStrip")
  }
}
