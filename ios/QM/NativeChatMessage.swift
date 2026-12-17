import SwiftUI

struct NativeChatMessageView: View {
  static let agentName = "QM"
  let message: ChatMessage
  let client: APIClient
  let showSpeaker: Bool
  let user: String
  var conversationID: String? = nil
  var onFork: (() -> Void)? = nil
  var onAskAbout: ((ChatMessage) -> Void)? = nil
  var forking = false
  var streaming = false
  var slack: NativeSlackRowStyle? = nil

  @Environment(\.horizontalSizeClass) private var horizontalSizeClass

  private var isUser: Bool { message.role == "user" }

  var askAbout: (() -> Void)? {
    guard let onAskAbout, message.role == "assistant", message.sequence != nil,
      !message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return nil }
    return { onAskAbout(message) }
  }

  private var messageLink: URL? {
    guard let conversationID, let sequence = message.sequence else { return nil }
    var components = URLComponents(
      url: client.baseURL.appendingPathComponent("s").appendingPathComponent(conversationID),
      resolvingAgainstBaseURL: false)
    components?.queryItems = [.init(name: "seq", value: String(sequence))]
    return components?.url
  }

  var body: some View {
    if let notice = message.notice {
      noticeView(notice)
    } else if let slack {
      NativeSlackRow(message: message, client: client, style: slack) { content }
        .tint(.brown)
        .contextMenu { if !streaming { messageActions } }
    } else {
      messageBody
    }
  }

  private var messageBody: some View {
    NativeMessageLayout(isUser: isUser, compact: horizontalSizeClass != .regular) {
      VStack(alignment: .leading, spacing: 8) {
        if message.steered {
          Label("Steered the running task", systemImage: "arrow.turn.down.right")
            .font(.caption).foregroundStyle(.secondary)
        }
        if message.role == "error", message.modelBudget == nil {
          Label("Task failed", systemImage: "exclamationmark.circle")
            .font(.subheadline.weight(.medium)).foregroundStyle(.red)
        } else if showSpeaker {
          Text(isUser ? message.speaker ?? "Input" : Self.agentName)
            .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
        }
        content
      }
      .padding(.horizontal, isUser ? 14 : 0)
      .padding(.vertical, isUser ? 10 : 0)
      .background(
        isUser ? QMTheme.surface.opacity(0.76) : .clear,
        in: RoundedRectangle(cornerRadius: 18)
      )
    }
    .tint(.brown)
    .contextMenu { if !streaming { messageActions } }
  }

  @ViewBuilder private var content: some View {
    if let via = message.via {
      Label(via, systemImage: "arrow.turn.down.right")
        .font(.caption).foregroundStyle(.secondary)
    }
    if !message.text.isEmpty {
      MessageMarkdown(text: message.text, client: client, files: message.referencedFiles)
        .lineSpacing(3)
    }
    if message.deleted || message.edited {
      Label(
        message.deleted ? "Deleted in Slack" : "Edited in Slack",
        systemImage: message.deleted ? "trash" : "pencil"
      )
      .font(.caption).foregroundStyle(.secondary)
    }
    if !message.reactions.isEmpty {
      HStack(spacing: 6) {
        ForEach(message.reactions, id: \.emoji) { reaction in
          Text("\(reaction.emoji) \(reaction.people.count)")
            .font(.caption)
            .padding(.horizontal, 8).padding(.vertical, 3)
            .overlay { Capsule().strokeBorder(QMTheme.border, lineWidth: 1) }
            .accessibilityLabel(
              "\(reaction.emoji) from \(reaction.people.formatted(.list(type: .and)))")
        }
      }
    }
    if let continuing = message.continuing {
      Label("Continuing: \(continuing)", systemImage: "arrow.clockwise")
        .font(.caption).foregroundStyle(.secondary)
    }
    if !message.earlier.isEmpty {
      DisclosureGroup("Edited") {
        ForEach(Array(message.earlier.enumerated()), id: \.offset) { _, text in
          MessageMarkdown(text: text, client: client, files: message.referencedFiles)
            .foregroundStyle(.secondary)
        }
      }
      .font(.caption).foregroundStyle(.secondary)
    }
    ForEach(message.playgrounds) { artifact in
      NativePlaygroundCard(artifact: artifact, client: client)
    }
    NativeTranscriptCards(message: message, client: client)
    ForEach(Array(message.files.enumerated()), id: \.offset) { _, file in
      FileAttachmentView(file: file, client: client)
    }
    if forking {
      NativeActionLabel(
        title: "Fork from here", busyTitle: "Forking conversation…", busy: true
      )
      .font(.footnote).foregroundStyle(.secondary)
    }
  }

  @ViewBuilder private func noticeView(_ notice: ChatNotice) -> some View {
    switch notice {
    case .approval(let verdict, let what, let approved, let expired, let covers):
      VStack(alignment: .leading, spacing: 6) {
        Label(
          verdict,
          systemImage: approved ? "checkmark.shield" : expired ? "clock" : "xmark.shield"
        )
        .font(.caption.weight(.medium))
        Text(what).font(.footnote).textSelection(.enabled)
        if let covers { Text(covers).font(.caption) }
      }
      .foregroundStyle(.secondary)
      .padding(.vertical, 4)
    case .revision(let action, let label, let text):
      VStack(alignment: .leading, spacing: 6) {
        Label(label, systemImage: action == "deleted" ? "trash" : "pencil")
          .font(.caption)
        if action == "edited", !text.isEmpty {
          Text(text).font(.footnote).textSelection(.enabled)
        }
      }
      .foregroundStyle(.secondary)
      .padding(.vertical, 4)
    case .subagent(let mail):
      NavigationLink {
        NativeConversationDestination(client: client, user: user, sessionID: mail.sessionID)
      } label: {
        subagentLabel(mail)
      }
      .buttonStyle(.plain)
    case .retracted(let reason, let text):
      DisclosureGroup {
        MessageMarkdown(text: text, client: client, files: message.referencedFiles)
      } label: {
        Label("Retracted: \(reason)", systemImage: "arrow.uturn.backward")
      }
      .font(.caption).foregroundStyle(.secondary)
      .padding(.vertical, 4)
    case .stopped(let label):
      Label(label, systemImage: "stop.circle")
        .font(.caption).foregroundStyle(.secondary)
        .padding(.vertical, 4)
    case .status(let text):
      Text(text).font(.caption).foregroundStyle(.secondary)
    }
  }

  private func subagentLabel(_ mail: SubagentMail) -> some View {
    HStack(spacing: 8) {
      HStack(spacing: 4) {
        Text(mail.title).lineLimit(1)
        Image(systemName: "chevron.right")
          .font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
      }
      .padding(.horizontal, 10).padding(.vertical, 4)
      .overlay { Capsule().strokeBorder(QMTheme.border, lineWidth: 1) }
      Text(mail.note).foregroundStyle(.secondary).fixedSize()
    }
    .font(.footnote)
    .frame(minHeight: 44)
    .contentShape(Rectangle())
  }

  @ViewBuilder private var messageActions: some View {
    if !message.text.isEmpty {
      let text = message.plainText ?? message.text
      Button("Copy message", systemImage: "doc.on.doc") {
        UIPasteboard.general.string = text
      }
      ShareLink(item: text) { Label("Share message", systemImage: "square.and.arrow.up") }
    }
    if let messageLink {
      Button("Copy message link", systemImage: "link") {
        UIPasteboard.general.url = messageLink
      }
    }
    if let onFork {
      Button("Fork from here", systemImage: "arrow.triangle.branch", action: onFork)
    }
    if let askAbout {
      Button("Ask about this message", systemImage: "text.bubble", action: askAbout)
    }
  }
}

private struct NativeMessageLayout: Layout {
  let isUser: Bool
  let compact: Bool

  private func contentProposal(_ proposal: ProposedViewSize) -> ProposedViewSize {
    guard isUser, let width = proposal.width else { return proposal }
    return ProposedViewSize(width: compact ? width * 0.86 : min(width * 0.72, 620), height: nil)
  }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    guard let content = subviews.first else { return .zero }
    let size = content.sizeThatFits(contentProposal(proposal))
    return CGSize(width: proposal.width ?? size.width, height: size.height)
  }

  func placeSubviews(
    in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()
  ) {
    subviews.first?.place(
      at: CGPoint(x: isUser ? bounds.maxX : bounds.minX, y: bounds.minY),
      anchor: isUser ? .topTrailing : .topLeading,
      proposal: contentProposal(ProposedViewSize(width: bounds.width, height: nil)))
  }
}
