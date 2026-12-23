import SwiftUI

@MainActor @Observable
final class ConversationBrowser {
  let client: APIClient
  var filter = ConversationFilter.active
  var query = ""
  private(set) var conversations: [Conversation] = []
  private(set) var nextCursor: String?
  private(set) var loaded = false
  private(set) var loadingMore = false
  var error: String?
  private let loader = LoadGuard()
  var loading: Bool { loader.loading }

  init(client: APIClient) {
    self.client = client
  }

  private var listQuery: [URLQueryItem] {
    let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
    return (filter == .active ? [] : [.init(name: "status", value: filter.rawValue.lowercased())])
      + (text.isEmpty ? [] : [.init(name: "q", value: text)])
  }

  func load() async {
    await loader.run {
      try await client.fetch("api/sessions", query: listQuery) as ConversationList
    } apply: { page in
      conversations = page.sessions.filter { !$0.isSubagent }
      nextCursor = page.nextCursor
      loaded = true
      error = nil
    } failed: {
      Log.background.failure("Loading conversations", $0)
      error = $0.localizedDescription
    }
  }

  func loadMore() async {
    guard let cursor = nextCursor, !loadingMore else { return }
    let revision = loader.revision
    loadingMore = true
    defer { loadingMore = false }
    do {
      let page: ConversationList = try await client.fetch(
        "api/sessions", query: listQuery + [.init(name: "before", value: cursor)])
      guard revision == loader.revision else { return }
      let known = Set(conversations.map(\.id))
      conversations += page.sessions.filter { !$0.isSubagent && !known.contains($0.id) }
      nextCursor = page.nextCursor
    } catch is CancellationError {
    } catch {
      Log.background.failure("Loading more conversations", error)
      self.error = error.localizedDescription
    }
  }

  func apply(_ patch: [String: Any], to id: String) {
    guard let index = conversations.firstIndex(where: { $0.id == id }) else { return }
    AppModel.apply(patch, to: &conversations[index])
    if !filter.includes(conversations[index]) { conversations.remove(at: index) }
  }
}

struct NativeConversationBrowser<MenuItems: View, SwipeItems: View>: View {
  @State private var model: ConversationBrowser
  let selectedThread: String?
  let onOpen: (Conversation) -> Void
  @ViewBuilder let menu: (Conversation, ConversationBrowser) -> MenuItems
  @ViewBuilder let swipe: (Conversation, ConversationBrowser) -> SwipeItems

  init(
    client: APIClient, selectedThread: String?, onOpen: @escaping (Conversation) -> Void,
    @ViewBuilder menu: @escaping (Conversation, ConversationBrowser) -> MenuItems,
    @ViewBuilder swipe: @escaping (Conversation, ConversationBrowser) -> SwipeItems
  ) {
    _model = State(initialValue: ConversationBrowser(client: client))
    self.selectedThread = selectedThread
    self.onOpen = onOpen
    self.menu = menu
    self.swipe = swipe
  }

  var body: some View {
    QMList(background: QMTheme.sidebar) {
      Picker("Show", selection: $model.filter) {
        ForEach(ConversationFilter.allCases, id: \.self) { Text($0.rawValue).tag($0) }
      }
      .pickerStyle(.segmented)
      .listRowSeparator(.hidden)
      if model.loading, !model.loaded {
        NativeConversationListLoading().listRowSeparator(.hidden)
      }
      ForEach(model.conversations) { conversation in
        Button {
          onOpen(conversation)
        } label: {
          NativeConversationRow(
            conversation: conversation, selected: selectedThread == conversation.threadRef)
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 0, trailing: 16))
        .listRowSeparator(.hidden)
        .listRowBackground(QMTheme.sidebar)
        .contextMenu { menu(conversation, model) }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) { swipe(conversation, model) }
      }
      if model.nextCursor != nil {
        Button {
          Task { await model.loadMore() }
        } label: {
          NativeActionLabel(
            title: "Show more conversations", busyTitle: "Loading…", busy: model.loadingMore
          )
          .frame(maxWidth: .infinity, minHeight: 44)
        }
        .disabled(model.loadingMore)
        .listRowSeparator(.hidden)
      }
      if let error = model.error, !model.conversations.isEmpty {
        Text(error).font(.footnote).foregroundStyle(.secondary).listRowSeparator(.hidden)
      }
    }
    .listStyle(.plain)
    .navigationTitle("Conversations")
    .searchable(text: $model.query, prompt: "Filter by title")
    .task(id: [model.filter.rawValue, model.query]) {
      if model.loaded {
        do { try await Task.sleep(for: .milliseconds(150)) } catch { return }
      }
      await model.load()
    }
    .refreshable { await model.load() }
    .overlay {
      if model.conversations.isEmpty, !model.loading {
        if let error = model.error {
          ContentUnavailableView(
            "Couldn’t load conversations", systemImage: "wifi.exclamationmark",
            description: Text(error))
        } else if !model.query.trimmingCharacters(in: .whitespaces).isEmpty {
          ContentUnavailableView.search(text: model.query)
        } else if model.loaded {
          let empty = ConversationEmptyState(filter: model.filter)
          ContentUnavailableView(
            empty.title, systemImage: empty.systemImage, description: Text(empty.description))
        }
      }
    }
  }
}
