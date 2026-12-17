import SwiftUI
import os

@MainActor @Observable
final class NativeSuggestedActivitiesModel {
  let client: APIClient
  private let refillDelay: Duration
  private var generated: [SuggestedActivity]?
  @ObservationIgnored private var request: UUID?
  @ObservationIgnored private var refill: Task<Void, Never>?

  init(client: APIClient, refillDelay: Duration = .seconds(3)) {
    self.client = client
    self.refillDelay = refillDelay
  }

  func activities(for identity: Identity) -> [SuggestedActivity] {
    Array((generated ?? identity.suggestedActivities ?? []).prefix(3))
  }

  func generate(for identity: Identity, refresh: Bool = false) async {
    guard identity.suggestedActivitiesGeneration == true else { return }
    let generation = client.generation
    let current = UUID()
    request = current
    for attempt in 0..<19 {
      do {
        var body: [String: Any] = [
          "timezone": TimeZone.current.identifier, "poll": refresh || attempt > 0,
        ]
        if refresh { body["refresh"] = true }
        let response: SuggestedActivitiesResponse = try await client.fetch(
          "api/suggested-activities", body: body)
        try Task.checkCancellation()
        guard client.generation == generation, request == current else { return }
        withAnimation(.smooth(duration: 0.45)) { generated = response.activities }
        if response.pending != true { return }
        try await Task.sleep(for: .seconds(10))
      } catch {
        Log.background.failure("Suggested activities", error)
        return
      }
    }
  }

  func dismiss(_ activity: SuggestedActivity, for identity: Identity) {
    request = nil
    withAnimation(.smooth(duration: 0.35)) {
      generated = (generated ?? identity.suggestedActivities ?? []).filter { $0.id != activity.id }
    }
    let saved = Task {
      do {
        struct Outcome: Decodable {}
        let _: Outcome = try await client.fetch(
          "api/suggested-activities/dismiss", body: ["id": activity.id])
      } catch {
        Log.background.failure("Dismiss suggested activity", error)
      }
    }
    refill?.cancel()
    refill = Task {
      try? await Task.sleep(for: refillDelay)
      await saved.value
      guard !Task.isCancelled else { return }
      await generate(for: identity, refresh: true)
    }
  }
}

struct NativeSuggestedActivityIcon: View {
  let icon: String?

  private static let emoji = [
    "schedule": "⏰", "app": "🛠️", "deck": "📊", "people": "👥", "calendar": "📅", "book": "📚",
  ]

  var body: some View {
    Group {
      if icon == "yc" {
        Text("Y").font(.system(size: 14)).foregroundStyle(.white)
          .frame(width: 17, height: 17)
          .background(Color(red: 1, green: 0.4, blue: 0))
      } else {
        Text(icon.map { Self.emoji[$0] ?? $0 } ?? "").font(.system(size: 17))
      }
    }
    .frame(width: 20)
    .accessibilityHidden(true)
  }
}

struct NativeSuggestedActivities: View {
  let model: NativeSuggestedActivitiesModel
  let identity: Identity
  let select: (SuggestedActivity) -> Void
  @State private var appeared = false

  var dismissible: Bool { identity.suggestedActivitiesGeneration == true }

  var body: some View {
    let activities = model.activities(for: identity)
    VStack(spacing: 0) {
      ForEach(Array(activities.enumerated()), id: \.element.id) { index, activity in
        HStack(spacing: 0) {
          Button {
            select(activity)
          } label: {
            HStack(spacing: 11) {
              NativeSuggestedActivityIcon(icon: activity.icon)
              Text(activity.title)
                .foregroundStyle(QMTheme.ink.opacity(0.85))
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
              if let source = activity.source {
                Text(source).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
              }
              if !dismissible {
                Image(systemName: "arrow.up.right").font(.caption2.weight(.medium))
                  .foregroundStyle(.secondary)
              }
            }
            .padding(.vertical, 14)
            .contentShape(Rectangle())
          }
          if dismissible {
            Button {
              model.dismiss(activity, for: identity)
            } label: {
              Image(systemName: "xmark").font(.caption2.weight(.medium))
                .foregroundStyle(.tertiary)
                .frame(width: 36, height: 44)
                .contentShape(Rectangle())
            }
            .accessibilityLabel("Dismiss suggestion: \(activity.title)")
          }
        }
        .font(.body)
        .buttonStyle(.plain)
        .overlay(alignment: .bottom) {
          if activity.id != activities.last?.id {
            Rectangle().fill(QMTheme.border).frame(height: 0.5)
          }
        }
        .opacity(appeared ? 1 : 0)
        .offset(y: appeared ? 0 : 8)
        .animation(.smooth(duration: 0.45).delay(0.1 + Double(index) * 0.07), value: appeared)
        .transition(.opacity.combined(with: .offset(y: 8)))
      }
    }
    .padding(.horizontal, 4)
    .onAppear { appeared = true }
    .task(id: identity.user) { await model.generate(for: identity) }
  }
}

enum NativeChatHeading {
  static let all = [
    "What can I help with?",
    "Ahoy, what are we after?",
    "What are we charting today?",
    "Where shall we set sail?",
    "What's the heading, captain?",
  ]

  static func next(_ defaults: UserDefaults = .standard) -> String {
    let index =
      defaults.object(forKey: "chat-cta").flatMap { $0 as? Int }.map { ($0 + 1) % all.count } ?? 0
    defaults.set(index, forKey: "chat-cta")
    return all[index]
  }
}
