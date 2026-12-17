import SwiftUI

extension Conversation {
  static let rowColors = [
    ("Red", "#f43f5e"), ("Amber", "#f59e0b"), ("Green", "#10b981"), ("Blue", "#3b82f6"),
    ("Purple", "#8b5cf6"), ("Pink", "#ec4899"),
  ]
  private static let legacyRowColors = [
    "#ef4444": "#f43f5e", "#22c55e": "#10b981", "#a855f7": "#8b5cf6",
  ]

  var rowColor: Color? {
    guard let raw = color?.lowercased() else { return nil }
    return NativeThemePalette.RGB.hex(Self.legacyRowColors[raw] ?? raw)?.color
  }
}

struct NativeConversationSection: Identifiable {
  let id: String
  let title: String?
  let icon: String
  var conversations: [Conversation]
  var context: WorkspaceContext? = nil
  var members: [WorkspaceContext.GroupMember] { context?.groupMembers ?? [] }

  var hasPreview: Bool { context?.isPersonal == false && conversations.count > 5 }

  func preview(showAll: Bool, selectedID: String?) -> [Conversation] {
    guard hasPreview, !showAll else { return conversations }
    return conversations.enumerated().filter { $0.offset < 5 || $0.element.id == selectedID }.map(
      \.element)
  }

  static func grouped(
    _ conversations: [Conversation], contexts: [String: WorkspaceContext]
  ) -> [Self] {
    var sections: [Self] = []
    let now = conversations.filter(\.needsYou)
    if !now.isEmpty {
      sections.append(Self(id: "now", title: "Now", icon: "bolt", conversations: now))
    }
    let rest = conversations.filter { !$0.needsYou }
    let pinned = rest.filter { $0.pinned == true }
    if !pinned.isEmpty {
      sections.append(Self(id: "pinned", title: "Pinned", icon: "pin", conversations: pinned))
    }
    let leading = sections.count
    var indices: [String: Int] = [:]
    for conversation in rest where conversation.pinned != true {
      if let context = contexts[conversation.scopeId] {
        if let index = indices[context.scopeId] {
          sections[index].conversations.append(conversation)
        } else {
          indices[context.scopeId] = sections.count
          sections.append(
            Self(
              id: "scope:\(context.scopeId)", title: context.title, icon: context.icon,
              conversations: [conversation], context: context))
        }
      } else if let last = sections.indices.last, sections[last].id.hasPrefix("recent:") {
        sections[last].conversations.append(conversation)
      } else {
        sections.append(
          Self(
            id: "recent:\(conversation.id)",
            title: leading > 0 && sections.count == leading ? "Recent" : nil, icon: "clock",
            conversations: [conversation]))
      }
    }
    for context in contexts.values where context.isPersonal && indices[context.scopeId] == nil {
      sections.append(
        Self(
          id: "scope:\(context.scopeId)", title: context.title, icon: context.icon,
          conversations: [], context: context))
    }
    return sections
  }
}

struct NativeConversationRow: View {
  let conversation: Conversation
  var showsContext = true
  var selected = false
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  private var context: String? {
    guard showsContext, let title = conversation.contextLabel else { return nil }
    return title == conversation.label ? nil : title
  }

  private var showsUnread: Bool { conversation.unread == true && !selected }
  private var unreadMentions: Int { showsUnread ? conversation.mentions ?? 0 : 0 }
  private var readOnly: Bool { !conversation.canReply && conversation.surface != "slack" }

  @ViewBuilder
  private var indicator: some View {
    if conversation.needsInput {
      Image(systemName: "questionmark.bubble").foregroundStyle(.secondary)
    } else if conversation.working == true {
      NativeWorkingMark()
    } else if unreadMentions > 0 {
      Text("\(unreadMentions)")
        .font(.caption2.weight(.semibold)).monospacedDigit()
        .foregroundStyle(QMTheme.onMention)
        .padding(.horizontal, 5).frame(minWidth: 18, minHeight: 18)
        .background(QMTheme.mention, in: Capsule())
    } else if showsUnread {
      Circle().fill(QMTheme.unread).frame(width: 8, height: 8)
    } else if conversation.surface == "slack" {
      Image("Service-slack")
        .resizable().renderingMode(.template).scaledToFit()
        .frame(width: 14, height: 14)
        .foregroundStyle(.secondary)
    }
  }

  var body: some View {
    HStack(spacing: 8) {
      indicator.frame(minWidth: 19)
      Text(conversation.label)
        .fontWeight(showsUnread ? .semibold : nil)
        .foregroundStyle(readOnly ? HierarchicalShapeStyle.secondary : .primary)
        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
        .fixedSize(horizontal: false, vertical: true)
        .layoutPriority(1)
      Spacer(minLength: 0)
      if let context {
        Text(context).font(.caption).foregroundStyle(.secondary)
          .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
          .frame(maxWidth: 110, alignment: .trailing)
      }
    }
    .font(.subheadline)
    .padding(.horizontal, 8).padding(.vertical, 4)
    .frame(minHeight: 40)
    .background(background, in: RoundedRectangle(cornerRadius: 10))
    .overlay(alignment: .leading) {
      if let tint = conversation.rowColor {
        Capsule().fill(tint).frame(width: 3).padding(.vertical, 7).padding(.leading, 2)
      }
    }
    .contentShape(Rectangle())
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(
      [
        conversation.label, conversation.surface == "slack" ? "Slack" : nil, context,
        unreadMentions > 0
          ? "\(unreadMentions) unread \(unreadMentions == 1 ? "mention" : "mentions")"
          : showsUnread ? "Unread" : nil,
        conversation.needsInput ? "Waiting for your reply" : nil,
        conversation.working == true ? "Working" : nil,
      ].compactMap { $0 }.joined(separator: ", ")
    )
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  private var background: Color {
    guard let tint = conversation.rowColor else { return selected ? QMTheme.surface : .clear }
    return tint.opacity(selected ? 0.21 : 0.09)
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

struct NativeConversationSections<MenuItems: View, SwipeItems: View>: View {
  let conversations: [Conversation]
  let contexts: [String: WorkspaceContext]
  let selectedThread: String?
  let onOpen: (Conversation) -> Void
  let onNew: (WorkspaceContext) -> Void
  @ViewBuilder let menu: (Conversation) -> MenuItems
  @ViewBuilder let swipe: (Conversation) -> SwipeItems
  @State private var collapsedScopes = Set<String>()
  @State private var expandedFolderScopes = Set<String>()

  var body: some View {
    let sections = NativeConversationSection.grouped(conversations, contexts: contexts)
    ForEach(sections) { section in
      conversationSection(section)
    }
    .onChange(of: selectedThread) {
      for section in sections
      where section.conversations.contains(where: { $0.threadRef == selectedThread }) {
        collapsedScopes.remove(section.id)
      }
    }
  }

  private var selectedID: String? {
    conversations.first { $0.threadRef == selectedThread }?.id
  }

  @ViewBuilder
  private func conversationSection(_ section: NativeConversationSection) -> some View {
    let expanded = !collapsedScopes.contains(section.id)
    if let title = section.title {
      HStack(spacing: 8) {
        if let context = section.context {
          Button {
            if !collapsedScopes.insert(section.id).inserted {
              collapsedScopes.remove(section.id)
            }
          } label: {
            HStack(spacing: 8) {
              Image(systemName: section.icon).frame(width: 18)
              Text(title).lineLimit(1)
              if !expanded, !section.conversations.isEmpty {
                Text("\(section.conversations.count)").monospacedDigit()
              }
              Spacer(minLength: 0)
              if !section.members.isEmpty { NativeGroupAvatars(members: section.members) }
              NativeDisclosureChevron(expanded: expanded)
            }
            .frame(minHeight: 40)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel(
            title
              + (section.members.isEmpty
                ? "" : ", with " + section.members.map(\.displayName).joined(separator: ", "))
          )
          .accessibilityValue(expanded ? "Expanded" : "Collapsed")
          .accessibilityHint("Show or hide conversations in this section")
          Button {
            onNew(context)
          } label: {
            Image(systemName: "plus").frame(width: 32, height: 40)
          }
          .buttonStyle(.borderless)
          .accessibilityLabel("Start a new chat in \(title)")
        } else {
          Image(systemName: section.icon).frame(width: 18)
          Text(title).lineLimit(1)
          Spacer(minLength: 0)
        }
      }
      .font(.subheadline)
      .foregroundStyle(.secondary)
      .frame(minHeight: 40)
      .listRowInsets(EdgeInsets(top: 8, leading: 20, bottom: 0, trailing: 12))
      .listRowSeparator(.hidden)
    }
    ForEach(
      expanded
        ? section.preview(
          showAll: expandedFolderScopes.contains(section.id), selectedID: selectedID) : []
    ) { conversation in
      Button {
        onOpen(conversation)
      } label: {
        NativeConversationRow(
          conversation: conversation, showsContext: section.context == nil,
          selected: selectedThread == conversation.threadRef)
      }
      .buttonStyle(.plain)
      .listRowInsets(EdgeInsets(top: 0, leading: 32, bottom: 0, trailing: 16))
      .listRowSeparator(.hidden)
      .listRowBackground(QMTheme.sidebar)
      .contextMenu { menu(conversation) }
      .swipeActions(edge: .trailing, allowsFullSwipe: false) { swipe(conversation) }
    }
    if expanded, section.hasPreview {
      Button(expandedFolderScopes.contains(section.id) ? "Show less" : "Show more") {
        if !expandedFolderScopes.insert(section.id).inserted {
          expandedFolderScopes.remove(section.id)
        }
      }
      .font(.subheadline).foregroundStyle(.secondary)
      .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
      .accessibilityLabel(
        (expandedFolderScopes.contains(section.id) ? "Show less in " : "Show more in ")
          + (section.title ?? "")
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
