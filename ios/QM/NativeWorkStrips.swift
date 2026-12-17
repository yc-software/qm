import SwiftUI

extension Duration {
  var elapsedText: String {
    let units: Set<Duration.UnitsFormatStyle.Unit> =
      components.seconds < 3600 ? [.minutes, .seconds] : [.hours, .minutes]
    return formatted(.units(allowed: units, width: .narrow, fractionalPart: .hide(rounded: .down)))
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
    if let summary = work.swarm.view?.summary {
      Button(action: openWorkers) {
        strip(summary, systemImage: "person.3")
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("swarmStrip")
    }
    if let background = work.background?.labels, let label = background.label {
      NavigationLink {
        NativeBackgroundView(client: chat.client, conversation: chat.conversation)
      } label: {
        strip(label, systemImage: background.jobs.isEmpty ? "waveform.path" : "gearshape")
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("backgroundStrip")
    }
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
}
