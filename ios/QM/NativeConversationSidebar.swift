import SwiftUI

struct NativeConversationSection: Identifiable {
  let id: String
  let title: String
  let icon: String
  var conversations: [Conversation]
  /// Mixes conversations from several scopes, so rows show their scope and never collapse.
  var crossScope = false
  var members: [WorkspaceContext.GroupMember] = []

  var hasPreview: Bool {
    !crossScope && conversations.count > 5
      && conversations.first.map { ScopeKind(scopeId: $0.scopeId) != .personal } == true
  }

  func preview(showAll: Bool, selectedID: String?) -> [Conversation] {
    guard hasPreview, !showAll else { return conversations }
    return conversations.enumerated().filter { $0.offset < 5 || $0.element.id == selectedID }.map(
      \.element)
  }

  static func grouped(
    _ conversations: [Conversation], contexts: [String: WorkspaceContext]
  ) -> [Self] {
    var sections: [Self] = []
    let waiting = conversations.filter { $0.awaitingInput == true }
    if !waiting.isEmpty {
      sections.append(
        Self(
          id: "waiting", title: "Waiting on you", icon: "clock", conversations: waiting,
          crossScope: true))
    }
    let rest = conversations.filter { $0.awaitingInput != true }
    let pinned = rest.filter { $0.pinned == true }
    if !pinned.isEmpty {
      sections.append(
        Self(id: "pinned", title: "Pinned", icon: "pin", conversations: pinned, crossScope: true))
    }
    var indices: [String: Int] = [:]
    for conversation in rest where conversation.pinned != true {
      let scope = conversation.scopeId
      if let index = indices[scope] {
        sections[index].conversations.append(conversation)
      } else {
        let context = contexts[scope]
        let kind = ScopeKind(scopeId: scope)
        let title = context?.title ?? conversation.contextLabel ?? "Personal"
        let icon =
          context?.icon
          ?? (kind == .channel
            ? "number" : kind == .group ? "person.2" : kind == .personal ? "person" : "folder")
        indices[scope] = sections.count
        sections.append(
          Self(
            id: "scope:\(scope)", title: title, icon: icon, conversations: [conversation],
            members: kind == .group ? context?.groupMembers ?? [] : []))
      }
    }
    return sections
  }

  static func rowOrder(
    _ conversations: [Conversation], contexts: [String: WorkspaceContext]
  ) -> [String] {
    grouped(conversations, contexts: contexts).flatMap { [$0.id] + $0.conversations.map(\.id) }
  }
}

struct NativeConversationRow: View {
  let conversation: Conversation
  var showsContext = true
  var contextTitle: String?
  var updating = false
  var selected = false
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  private var context: String? {
    guard showsContext else { return nil }
    let title = contextTitle ?? conversation.contextLabel
    return title == conversation.label ? nil : title
  }

  private var showsUnread: Bool { conversation.unread == true && !selected }
  private var unreadMentions: Int { showsUnread ? conversation.mentions ?? 0 : 0 }

  var body: some View {
    HStack(spacing: 8) {
      if conversation.working == true { NativeWorkingMark() }
      if conversation.surface == "slack" {
        Image("Service-slack")
          .resizable().renderingMode(.template).scaledToFit()
          .frame(width: 14, height: 14)
          .foregroundStyle(.secondary)
      }
      Text(conversation.label)
        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
        .fixedSize(horizontal: false, vertical: true)
        .layoutPriority(1)
      Spacer(minLength: 0)
      if let context {
        Text(context).font(.caption).foregroundStyle(.secondary)
          .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
          .frame(maxWidth: 110, alignment: .trailing)
      }
      if updating {
        ProgressView().controlSize(.mini)
      } else if conversation.awaitingInput == true {
        Image(systemName: "clock").foregroundStyle(.secondary)
      }
      if let emoji = conversation.status?.emoji, !emoji.isEmpty {
        Text(emoji)
      }
      if unreadMentions > 0 {
        Text("\(unreadMentions)")
          .font(.caption2.weight(.semibold)).monospacedDigit()
          .foregroundStyle(QMTheme.onMention)
          .padding(.horizontal, 5).frame(minWidth: 18, minHeight: 18)
          .background(QMTheme.mention, in: Capsule())
      } else if showsUnread {
        Circle().fill(QMTheme.unread).frame(width: 8, height: 8)
      }
    }
    .font(.subheadline)
    .padding(.horizontal, 8).padding(.vertical, 4)
    .frame(minHeight: 40)
    .background(selected ? QMTheme.surface : .clear, in: RoundedRectangle(cornerRadius: 10))
    .contentShape(Rectangle())
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(
      [
        conversation.label, conversation.surface == "slack" ? "Slack" : nil, context,
        unreadMentions > 0
          ? "\(unreadMentions) unread \(unreadMentions == 1 ? "mention" : "mentions")"
          : showsUnread ? "Unread" : nil,
        conversation.awaitingInput == true ? "Needs attention" : nil,
        conversation.working == true ? "Working" : nil,
        conversation.status?.text, updating ? "Updating" : nil,
      ].compactMap { $0 }.joined(separator: ", ")
    )
    .accessibilityAddTraits(selected ? .isSelected : [])
  }
}

struct NativeGroupAvatars: View {
  let members: [WorkspaceContext.GroupMember]
  var shown: [WorkspaceContext.GroupMember] {
    members.count > 3 ? Array(members.prefix(2)) : members
  }
  var remaining: Int { members.count - shown.count }

  var body: some View {
    HStack(spacing: -4) {
      ForEach(shown) { member in
        AsyncImage(url: photoURL(member.avatarUrl)) { image in
          image.resizable().scaledToFill()
        } placeholder: {
          Text(String(member.displayName.prefix(1)).uppercased())
            .font(.system(size: 10, weight: .medium))
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(QMTheme.surface)
        }
        .frame(width: 22, height: 22)
        .clipShape(RoundedRectangle(cornerRadius: 5))
        .overlay { RoundedRectangle(cornerRadius: 5).stroke(QMTheme.sidebar, lineWidth: 1.5) }
      }
      if remaining > 0 {
        Text("+\(remaining)").font(.system(size: 9, weight: .medium))
          .frame(width: 22, height: 22)
          .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 5))
          .overlay { RoundedRectangle(cornerRadius: 5).stroke(QMTheme.sidebar, lineWidth: 1.5) }
      }
    }
    .fixedSize()
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("With " + members.map(\.displayName).joined(separator: ", "))
  }

  private func photoURL(_ value: String?) -> URL? {
    guard let value, let url = URL(string: value), url.scheme == "https" else { return nil }
    return url
  }
}

struct NativeConversationSections<Actions: View>: View {
  let conversations: [Conversation]
  let contexts: [String: WorkspaceContext]
  let selectedID: String?
  let updatingIDs: Set<String>
  let onOpen: (Conversation) -> Void
  @ViewBuilder let actions: (Conversation) -> Actions
  @State private var collapsedScopes = Set<String>()
  @State private var expandedFolderScopes = Set<String>()
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    ForEach(NativeConversationSection.grouped(conversations, contexts: contexts)) { section in
      conversationSection(section, contexts: contexts)
    }
  }

  @ViewBuilder
  private func conversationSection(
    _ section: NativeConversationSection, contexts: [String: WorkspaceContext]
  ) -> some View {
    let expanded = !collapsedScopes.contains(section.id)
    Button {
      withAnimation(reduceMotion ? nil : QMMotion.glide) {
        if !collapsedScopes.insert(section.id).inserted {
          collapsedScopes.remove(section.id)
        }
      }
    } label: {
      HStack(spacing: 8) {
        Image(systemName: section.icon)
          .frame(width: 18)
        Text(section.title).lineLimit(1)
        Spacer(minLength: 0)
        if !section.members.isEmpty { NativeGroupAvatars(members: section.members) }
        NativeDisclosureChevron(expanded: expanded)
      }
      .font(.subheadline)
      .foregroundStyle(.secondary)
      .frame(minHeight: 40)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(
      section.title
        + (section.members.isEmpty
          ? "" : ", with " + section.members.map(\.displayName).joined(separator: ", "))
    )
    .accessibilityValue(expanded ? "Expanded" : "Collapsed")
    .accessibilityHint("Show or hide conversations in this section")
    .listRowInsets(EdgeInsets(top: 8, leading: 20, bottom: 0, trailing: 20))
    .listRowSeparator(.hidden)
    ForEach(
      expanded
        ? section.preview(
          showAll: expandedFolderScopes.contains(section.id), selectedID: selectedID) : []
    ) { conversation in
      Button {
        onOpen(conversation)
      } label: {
        NativeConversationRow(
          conversation: conversation,
          showsContext: section.crossScope,
          contextTitle: contexts[conversation.scopeId].flatMap {
            $0.isPersonal ? nil : $0.title
          },
          updating: updatingIDs.contains(conversation.id),
          selected: selectedID == conversation.id)
      }
      .buttonStyle(.plain)
      .listRowInsets(EdgeInsets(top: 0, leading: 32, bottom: 0, trailing: 16))
      .listRowSeparator(.hidden)
      .listRowBackground(QMTheme.sidebar)
      .contextMenu { actions(conversation) }
      .swipeActions(edge: .trailing, allowsFullSwipe: false) {
        actions(conversation)
      }
    }
    if expanded, section.hasPreview {
      Button(expandedFolderScopes.contains(section.id) ? "Show less" : "Show more") {
        withAnimation(reduceMotion ? nil : QMMotion.glide) {
          if !expandedFolderScopes.insert(section.id).inserted {
            expandedFolderScopes.remove(section.id)
          }
        }
      }
      .font(.subheadline).foregroundStyle(.secondary)
      .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
      .accessibilityLabel(
        (expandedFolderScopes.contains(section.id) ? "Show less in " : "Show more in ")
          + section.title
      )
      .accessibilityValue(
        expandedFolderScopes.contains(section.id) ? "Expanded" : "Collapsed"
      )
      .listRowInsets(EdgeInsets(top: 0, leading: 40, bottom: 0, trailing: 16))
      .listRowSeparator(.hidden)
      .listRowBackground(QMTheme.sidebar)
    }
  }

}
