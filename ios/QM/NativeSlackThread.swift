import SwiftUI

struct NativeSlackThreadLayout {
  private(set) var continued = Set<String>()

  init(_ messages: [ChatMessage]) {
    var previous: String?
    for message in messages {
      let speaker: String? =
        if !Self.shows(message) { nil } else if message.role == "assistant" {
          "assistant"
        } else { message.speakerID }
      if let speaker, speaker == previous { continued.insert(message.id) }
      previous = speaker
    }
  }

  static func shows(_ message: ChatMessage) -> Bool {
    guard message.notice == nil,
      !message.text.isEmpty || !message.files.isEmpty || !message.playgrounds.isEmpty
    else { return false }
    return message.role == "assistant" || message.role == "user" && message.slackTimestamp != nil
  }
}

struct NativeSlackRowStyle {
  let continued: Bool
  let appIconURL: URL?
}

struct NativeSlackRow<Content: View>: View {
  let message: ChatMessage
  let client: APIClient
  let style: NativeSlackRowStyle
  @ViewBuilder let content: () -> Content

  private var isAgent: Bool { message.role == "assistant" }
  private var name: String {
    isAgent ? NativeChatMessageView.agentName : message.speaker ?? "Someone"
  }
  private var time: Date? {
    if let stamp = message.slackTimestamp.flatMap(Double.init) {
      return Date(timeIntervalSince1970: stamp)
    }
    return message.createdAt.map { Date(timeIntervalSince1970: $0 / 1000) }
  }

  var body: some View {
    HStack(alignment: .top, spacing: 10) {
      if style.continued {
        Color.clear.frame(width: 36, height: 1)
      } else {
        NativeSlackAvatar(
          name: name, speakerID: isAgent ? nil : message.speakerID,
          imageURL: isAgent ? style.appIconURL : nil, client: client)
      }
      VStack(alignment: .leading, spacing: 4) {
        if !style.continued { header }
        content()
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  private var header: some View {
    HStack(alignment: .firstTextBaseline, spacing: 6) {
      Text(name).font(.subheadline.weight(.bold))
      if isAgent {
        Text("APP")
          .font(.caption2.weight(.bold)).foregroundStyle(.secondary)
          .padding(.horizontal, 4).padding(.vertical, 1)
          .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 3))
      }
      if let time {
        Text(MessageTime.format(time)).font(.caption).foregroundStyle(.secondary)
      }
    }
    .accessibilityElement(children: .combine)
  }
}

private struct NativeSlackAvatar: View {
  let name: String
  let speakerID: String?
  let imageURL: URL?
  let client: APIClient
  @State private var resolved: URL?

  var body: some View {
    NativePersonAvatar(key: speakerID ?? name, name: name, url: imageURL ?? resolved)
      .task(id: speakerID) {
        guard imageURL == nil, let speakerID else { return }
        resolved = await DirectoryPeople.person(speakerID, client: client)?.avatar
      }
  }
}
