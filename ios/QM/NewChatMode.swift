import SwiftUI

enum NewChatMode: String, Codable, CaseIterable {
  case hidden, fireAndForget

  var title: String {
    switch self {
    case .hidden: "Hidden chat"
    case .fireAndForget: "Fire and forget"
    }
  }

  var detail: String {
    switch self {
    case .hidden: "Not saved to history, memory, or files. Cleared when you leave."
    case .fireAndForget:
      "Send it and walk away. It gets done without asking you, and you hear back only if it’s truly blocked."
    }
  }

  var icon: Image {
    switch self {
    case .hidden: Image("NewChat-ghost")
    case .fireAndForget: Image("NewChat-chevrons-up")
    }
  }

  var turnOption: String {
    switch self {
    case .hidden: "ephemeral"
    case .fireAndForget: "fireAndForget"
    }
  }
}

struct NewChatModeGreeting: View {
  let mode: NewChatMode

  var body: some View {
    VStack(spacing: 12) {
      mode.icon.resizable().renderingMode(.template).scaledToFit()
        .frame(width: 26, height: 26)
        .accessibilityHidden(true)
      Text(mode.title)
        .font(.custom("IowanOldStyle-Roman", size: 28, relativeTo: .title))
      Text(mode.detail).font(.subheadline).foregroundStyle(.secondary)
    }
    .foregroundStyle(QMTheme.ink)
    .multilineTextAlignment(.center)
    .padding(.horizontal, 22)
    .frame(maxWidth: .infinity)
  }
}
