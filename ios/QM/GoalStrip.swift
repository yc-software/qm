import SwiftUI

extension Conversation {
  struct Goal: Codable, Hashable {
    let objective: String
    var status: String
    var floor: String? = nil
    let createdAt: Double
  }
}

extension Conversation.Goal {
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    objective = try c.decode(String.self, forKey: .objective)
    status = try c.decode(String.self, forKey: .status)
    floor = c.logged(String.self, forKey: .floor)
    createdAt = try c.decode(Double.self, forKey: .createdAt)
  }
}

extension ChatModel {
  func cancelGoal() async {
    guard goalStrip != nil, !cancellingGoal else { return }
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
    guard goalStrip != nil, !resumingGoal, !cancellingGoal, activeRunID == nil, !sending, !uploading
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
      await send(NativeTranscript.shared.resumePrompt)
    } catch { self.error = error.localizedDescription }
  }
}

struct GoalStrip: View {
  let model: ChatModel
  let goal: NativeTranscript.GoalStrip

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
        Text(goal.title).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
        Text(goal.objective).font(.footnote).lineLimit(1)
        Text(goal.worked).font(.caption2).foregroundStyle(.secondary).monospacedDigit()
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
