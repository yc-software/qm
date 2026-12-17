import SwiftUI

extension EnvironmentValues {
  @Entry var qmIdentity: Identity? = nil
  @Entry var qmSessionID: String? = nil
  @Entry var qmAppPins: AppPinsModel? = nil
}

@main
struct QMApp: App {
  @UIApplicationDelegateAdaptor private var delegate: QMAppDelegate
  var body: some Scene {
    WindowGroup { RootView(model: delegate.model).tint(QMTheme.ink) }
  }
}

struct RootView: View {
  private enum Page: Hashable {
    case search, browse, setup
  }

  @State private var page = ShellPage.main

  @State private var homePath: [Page] = []
  @Bindable var model: AppModel
  @State private var selectedConversation: Conversation?
  @State private var openedAt: RequestedConversation?
  @State private var showingConversations = false
  @AppStorage("appearance") private var appearance = "system"
  @AppStorage("webOnly") private var webOnly = false
  @State private var rename: Conversation?
  @State private var renameBrowser: ConversationBrowser?
  @State private var renamedTitle = ""
  @State private var sharing: Conversation?
  @State private var choosingWorkspace = false
  @State private var confirmingSignOut = false
  @Environment(\.scenePhase) private var phase
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var listDrawn = false

  private var narrowing: Bool {
    model.narrowing || model.webOnly != webOnly
  }

  private var visibleConversations: [Conversation] {
    model.visibleConversations(webOnly: webOnly)
  }

  private var home: some View {
    let contexts = Dictionary(uniqueKeysWithValues: model.contexts.map { ($0.scopeId, $0) })
    let sections = NativeConversationSection.grouped(visibleConversations, contexts: contexts)
    return NavigationStack(path: $homePath) {
      Group {
        if let identity = model.identity {
          QMList(background: QMTheme.sidebar) {
            if webOnly {
              HStack {
                Text("Web conversations").foregroundStyle(.secondary)
                Spacer()
                Button("Show all") { webOnly = false }
                  .buttonStyle(.borderless)
                  .accessibilityLabel("Show all conversations")
              }
              .font(.subheadline)
              .listRowSeparator(.hidden)
            }
            if model.showingInitialConversationLoad {
              NativeConversationListLoading()
                .listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 0, trailing: 20))
                .listRowSeparator(.hidden)
            }
            NativeConversationSections(
              sections: sections, contexts: contexts,
              selectedThread: selectedConversation?.threadRef, onOpen: open, onNew: newChat,
              menu: { conversationMenu($0) }, swipe: { conversationSwipe($0) }
            )
            .id(model.client?.baseURL)
            loadMoreRow
            emptyState(identity)
              .listRowBackground(QMTheme.sidebar)
              .listRowSeparator(.hidden)
          }
          .listStyle(.plain)
          .listSectionSpacing(0)
          .listRowSpacing(0)
          .animation(
            reduceMotion || !listDrawn || sections.isEmpty ? nil : QMMotion.glide,
            value: sections.flatMap { [$0.id] + $0.conversations.map(\.id) }
          )
          .onChange(of: sections.isEmpty, initial: true) { listDrawn = !sections.isEmpty }
          .environment(\.defaultMinListRowHeight, 40)
          .frame(maxWidth: QMTheme.conversationWidth)
          .frame(maxWidth: .infinity)
          .scrollContentBackground(.hidden)
          .background(QMTheme.sidebar)
          .refreshable { await model.refresh() }
          .contentMargins(.top, 4, for: .scrollContent)
          .toolbar(.hidden, for: .navigationBar)
          .safeAreaInset(edge: .top, spacing: 0) { listHeader(identity) }
        } else if model.client?.hasSession == true {
          workspaceConnection
        } else {
          WelcomeView(model: model, choosingWorkspace: $choosingWorkspace)
        }
      }
      .navigationTitle("")
      .navigationBarTitleDisplayMode(.inline)
      .safeAreaInset(edge: .bottom) {
        if model.identity != nil, !model.conversations.isEmpty {
          ConversationErrorBanner(model: model)
        }
      }
      .navigationDestination(for: Page.self) { page in
        if let client = model.client, let identity = model.identity {
          switch page {
          case .search:
            SearchView(client: client, identity: identity) { id, sequence in
              Task { await model.openConversation(id, sequence: sequence) }
            }
          case .browse:
            NativeConversationBrowser(
              client: client, selectedThread: selectedConversation?.threadRef, onOpen: open,
              menu: { conversationMenu($0, in: $1) }, swipe: { conversationSwipe($0, in: $1) })
          case .setup: NativeSetupView(client: client, identity: identity)
          }
        }
      }
    }
    // On the stack, not its root, so pushed pages also stay clear of the nav.
    .modifier(NavRoom())
  }

  var body: some View {
    NativeConversationDrawer(
      isOpen: $showingConversations, hasSelection: model.identity != nil && model.client != nil,
      showsSidebarPage: !homePath.isEmpty
    ) {
      home
    } detail: {
      shell
    }
    .modifier(
      ShellChrome(
        model: model, showingConversations: $showingConversations, page: $page,
        blankChat: blankChat, onNew: newChat)
    )
    .environment(\.qmIdentity, model.identity)
    .environment(\.qmAppPins, model.appPins)
    .environment(model)
    .alert(
      "Rename conversation",
      isPresented: Binding(get: { rename != nil }, set: { if !$0 { rename = nil } })
    ) {
      TextField("Title", text: $renamedTitle)
      Button("Cancel", role: .cancel) { rename = nil }
      Button("Save") {
        if let conversation = rename {
          let title = renamedTitle.trimmingCharacters(in: .whitespacesAndNewlines)
          if title != conversation.label {
            let value: Any =
              title.isEmpty || title == conversation.defaultTitle ? NSNull() : title
            update(conversation, ["title": value], in: renameBrowser)
          }
        }
        rename = nil
      }
      .disabled(rename.map { model.updatingConversationIDs.contains($0.id) } ?? true)
    }
    .preferredColorScheme(
      appearance == "custom"
        ? NativeThemeStore.shared.palette.map { $0.dark ? .dark : .light }
        : appearance == "dark" ? .dark : appearance == "light" ? .light : nil
    )
    .onChange(of: appearance) { NativeThemeStore.shared.enabled = appearance == "custom" }
    .sheet(isPresented: $choosingWorkspace) { WorkspacePicker(model: model) }
    .sheet(item: $sharing) { conversation in
      if let client = model.client {
        NativeConversationShare(client: client, conversation: conversation)
      }
    }
    .onOpenURL { model.openLink($0) }
    .alert(
      "Couldn’t open the conversation",
      isPresented: Binding(
        get: { model.linkError != nil }, set: { if !$0 { model.linkError = nil } })
    ) {
      Button("OK", role: .cancel) { model.linkError = nil }
    } message: {
      Text(model.linkError ?? "")
    }
    .alert(
      "Switch to \(model.linkedWorkspace?.host() ?? "this workspace")?",
      isPresented: Binding(
        get: { model.linkedWorkspace != nil }, set: { if !$0 { model.dismissLinkedWorkspace() } })
    ) {
      Button("Cancel", role: .cancel) { model.dismissLinkedWorkspace() }
      Button("Switch") {
        choosingWorkspace = false
        guard model.confirmLinkedWorkspace() else { return }
        Task { await model.signInOrRestore() }
      }
    } message: {
      Text(
        model.identity == nil
          ? "QM will sign in to this workspace."
          : "Switching signs you out and clears local drafts for this account.")
    }
    .confirmationDialog(
      "Sign out of QM?", isPresented: $confirmingSignOut, titleVisibility: .visible
    ) {
      Button("Sign out", role: .destructive) {
        selectedConversation = nil
        homePath = []
        showingConversations = true
        model.signOut()
      }
    } message: {
      Text("Signing out clears unsent drafts for this account on this device.")
    }
    .onChange(of: model.client?.baseURL) {
      selectedConversation = nil
      homePath = []
      showingConversations = true
    }
    .modifier(
      ConversationDrawerEffects(
        isOpen: $showingConversations, selected: selectedConversation, phase: phase, model: model)
    )
    .task(id: webOnly) { await model.narrow(webOnly: webOnly) }
    .onChange(of: model.startedConversation) { _, started in
      if let started, started.threadRef == selectedConversation?.threadRef {
        selectedConversation = started
      }
    }
    .onChange(of: model.requestedConversation, initial: true) { _, request in
      guard let request else { return }
      model.requestedConversation = nil
      open(request.conversation, at: request.sequence)
    }
    .onChange(of: model.client?.hasSession) { _, hasSession in
      if hasSession == false {
        selectedConversation = nil
        homePath = []
        showingConversations = true
        model.resetAfterSessionLoss()
      }
    }
  }

  private func open(_ conversation: Conversation) {
    open(conversation, at: nil)
  }

  private func open(_ conversation: Conversation, at sequence: Int?) {
    UIApplication.shared.sendAction(
      #selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    selectedConversation = conversation
    openedAt = RequestedConversation(conversation: conversation, sequence: sequence)
    homePath = []
    page = .main
    showingConversations = false
    if conversation.surface != "web" { webOnly = false }
  }

  @ViewBuilder
  private var workspaceConnection: some View {
    if model.error != nil {
      ContentUnavailableView {
        Label("Couldn’t connect to your workspace", systemImage: "wifi.exclamationmark")
      } description: {
        Text("Your sign-in is saved. We’ll reconnect when your workspace is available.")
      } actions: {
        Button {
          Task { await model.restore() }
        } label: {
          NativeActionLabel(title: "Try again", busyTitle: "Connecting…", busy: model.loading)
        }.disabled(model.loading)
        Button("Change workspace") { choosingWorkspace = true }
      }
      .accessibilityIdentifier("workspaceConnectionError")
    } else {
      // The launch loader itself is drawn above the whole app (see `ShellChrome`).
      QMTheme.paper.ignoresSafeArea()
    }
  }

  @ViewBuilder
  private func emptyState(_ identity: Identity) -> some View {
    if visibleConversations.isEmpty && !model.showingInitialConversationLoad && !narrowing {
      if model.error != nil && model.conversations.isEmpty {
        ContentUnavailableView {
          Label("Couldn’t load conversations", systemImage: "wifi.exclamationmark")
        } description: {
          Text("Check your connection and try again.")
        } actions: {
          Button {
            Task { await model.load() }
          } label: {
            NativeActionLabel(title: "Try again", busyTitle: "Loading…", busy: model.loading)
          }.disabled(model.loading)
        }
        .accessibilityIdentifier("conversationLoadError")
      } else if webOnly {
        ContentUnavailableView {
          Label("No web conversations", systemImage: "bubble.left")
        } description: {
          Text("Your conversation filter is hiding Slack conversations.")
        } actions: {
          Button("Show all conversations") { webOnly = false }
        }
      } else {
        let empty = ConversationEmptyState(filter: .active)
        ContentUnavailableView(
          empty.title, systemImage: empty.systemImage, description: Text(empty.description))
        if model.client != nil {
          NavigationLink("Set up QM", value: Page.setup)
        }
      }
    }
  }

  private func accountMenu(_ identity: Identity) -> some View {
    Menu {
      Text(identity.displayName ?? identity.user)
      Toggle("Web conversations only", isOn: $webOnly)
      Button("Change workspace") { choosingWorkspace = true }
      Picker("App appearance", selection: $appearance) {
        Text("System").tag("system")
        Text("Light").tag("light")
        Text("Dark").tag("dark")
        if let palette = NativeThemeStore.shared.palette {
          Text(palette.name).tag("custom")
        }
      }
      Button("Sign out", role: .destructive) { confirmingSignOut = true }
    } label: {
      Image(systemName: "gearshape")
    }
    .accessibilityLabel("Account and settings")
  }

  // The main screen: the open conversation or More, with a small nav underneath.
  @ViewBuilder
  private var shell: some View {
    if let client = model.client, let identity = model.identity {
      if page == .voice {
        NavigationStack { VoiceView(client: client) }
          .modifier(NavRoom())
      } else if page == .more {
        NavigationStack { MoreGrid(identity: identity, client: client) }
          .modifier(NavRoom())
      } else if let conversation = selectedConversation {
        let opened = openedAt?.conversation.threadRef == conversation.threadRef ? openedAt : nil
        NavigationStack {
          ChatView(
            model: ChatModel(
              conversation: conversation, client: client, user: identity.user,
              knownSession: conversation.localOnly != true),
            initialSequence: opened?.sequence, jump: opened)
        }
        .modifier(NavRoom(composer: true))
        .id(conversation.threadRef)
        .environment(\.scenePhase, homePath.isEmpty ? phase : .background)
      } else {
        QMTheme.paper.ignoresSafeArea()
          .task { selectedConversation = model.newConversation() }
      }
    }
  }

  private var blankChat: Bool { page == .main && selectedConversation?.localOnly == true }

  private func newChat() {
    // Already on a blank chat: just bring it back instead of doing nothing.
    if blankChat {
      showingConversations = false
    } else if let conversation = model.newConversation() {
      open(conversation)
    }
  }

  private func newChat(in context: WorkspaceContext) {
    guard let identity = model.identity else { return }
    open(
      .draft(
        user: identity.user, scopeId: context.scopeId,
        channelName: context.isPersonal ? nil : context.name))
  }

  // Search and settings float in a glass pill; the list scrolls all the way up behind it.
  private func listHeader(_ identity: Identity) -> some View {
    HStack {
      Spacer()
      HStack(spacing: 0) {
        NavigationLink(value: Page.search) {
          Image(systemName: "magnifyingglass").frame(width: 44, height: 44)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Search")
        NavigationLink(value: Page.browse) {
          Image(systemName: "tray.full").frame(width: 44, height: 44)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("All conversations")
        accountMenu(identity).frame(width: 44, height: 44)
      }
      .font(.system(size: 18, weight: .medium))
      .foregroundStyle(QMTheme.ink)
      .padding(.horizontal, 4)
      .modifier(GlassPill())
    }
    .padding(.horizontal, 16)
    .padding(.bottom, 4)
  }

  @ViewBuilder
  private var loadMoreRow: some View {
    if model.nextCursor != nil, !model.showingInitialConversationLoad {
      Button {
        Task { await model.loadMore() }
      } label: {
        NativeActionLabel(
          title: "Show more conversations", busyTitle: "Loading…", busy: model.loadingMore
        )
        .frame(maxWidth: .infinity, minHeight: 44)
      }
      .disabled(model.loadingMore)
      .listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 0, trailing: 20))
      .listRowSeparator(.hidden)
      .listRowBackground(QMTheme.sidebar)
    }
  }

  private func update(
    _ conversation: Conversation, _ patch: [String: Any], in browser: ConversationBrowser? = nil
  ) {
    browser?.apply(patch, to: conversation.id)
    if patch["archived"] as? Bool == true, selectedConversation?.id == conversation.id {
      selectedConversation = nil
    }
    Task {
      if await !model.update(conversation, patch: patch) { await browser?.load() }
    }
  }

  @ViewBuilder
  private func conversationSwipe(
    _ conversation: Conversation, in browser: ConversationBrowser? = nil
  ) -> some View {
    if conversation.localOnly != true {
      Button(conversation.pinned == true ? "Unpin" : "Pin", systemImage: "pin") {
        update(conversation, ["pinned": conversation.pinned != true], in: browser)
      }
      .tint(QMTheme.ink)
      .disabled(model.updatingConversationIDs.contains(conversation.id))
      Button(
        conversation.archived == true ? "Unarchive" : "Archive", systemImage: "archivebox"
      ) {
        update(conversation, ["archived": conversation.archived != true], in: browser)
      }
      .tint(QMTheme.navy)
      .disabled(model.updatingConversationIDs.contains(conversation.id))
    }
  }

  @ViewBuilder
  private func conversationMenu(
    _ conversation: Conversation, in browser: ConversationBrowser? = nil
  ) -> some View {
    if conversation.localOnly != true, let client = model.client {
      conversationSwipe(conversation, in: browser)
      Group {
        Button(
          conversation.unread == true ? "Mark as read" : "Mark as unread",
          systemImage: conversation.unread == true ? "envelope.open" : "envelope.badge"
        ) {
          update(conversation, ["unread": conversation.unread != true], in: browser)
        }
        Button("Share", systemImage: "square.and.arrow.up") { sharing = conversation }
        Button("Copy link", systemImage: "link") {
          UIPasteboard.general.url = client.url("s/\(conversation.id)")
        }
        Button("Rename", systemImage: "pencil") {
          renamedTitle = conversation.label
          renameBrowser = browser
          rename = conversation
        }
        Button("Refresh title", systemImage: "arrow.clockwise") {
          Task {
            if let title = await model.refreshTitle(conversation) {
              browser?.apply(["title": title], to: conversation.id)
            }
          }
        }
        Menu("Color", systemImage: "paintpalette") {
          ForEach(Conversation.rowColors, id: \.1) { name, color in
            Button {
              update(conversation, ["color": color], in: browser)
            } label: {
              Label {
                Text(name)
              } icon: {
                Image(systemName: "circle.fill").symbolRenderingMode(.palette)
                  .foregroundStyle(NativeThemePalette.RGB.hex(color)?.color ?? .clear)
              }
            }
          }
          if conversation.color != nil {
            Button("Clear color") { update(conversation, ["color": NSNull()], in: browser) }
          }
        }
      }
      .disabled(model.updatingConversationIDs.contains(conversation.id))
    }
  }
}

struct ConversationEmptyState {
  let title: String
  let systemImage: String
  let description: String

  init(filter: ConversationFilter) {
    switch filter {
    case .active:
      title = "Give QM something to do"
      systemImage = "bubble.left.and.text.bubble.right"
      description = "Start a conversation. Your work stays in sync with QM on the web."
    case .waiting:
      title = "Nothing is waiting on you"
      systemImage = "checkmark.circle"
      description = "Conversations that need your approval or an answer will appear here."
    case .archived:
      title = "No archived conversations"
      systemImage = "archivebox"
      description = "Archive a conversation to keep it out of the way without deleting it."
    }
  }
}

private struct ConversationErrorBanner: View {
  @Bindable var model: AppModel

  var body: some View {
    VStack(spacing: 0) {
      if model.identity != nil, let error = model.error {
        HStack {
          Text(error).font(.footnote)
          Button {
            Task { await model.restore() }
          } label: {
            NativeActionLabel(title: "Reload", busyTitle: "Loading…", busy: model.loading)
          }.disabled(model.loading)
        }
        .padding().frame(maxWidth: .infinity).background(.regularMaterial)
        .accessibilityIdentifier("conversationErrorBanner")
      }
    }
  }
}

// Reads the drawer's open state here rather than in RootView, so opening or closing the
// drawer re-runs this modifier alone instead of RootView and the conversation inside it.
private struct ConversationDrawerEffects: ViewModifier {
  @Binding var isOpen: Bool
  let selected: Conversation?
  let phase: ScenePhase
  let model: AppModel

  private var syncURL: URL? {
    guard phase == .active, model.identity != nil, model.client?.hasSession == true else {
      return nil
    }
    return model.client?.baseURL
  }

  private var openConversation: Conversation? { isOpen ? nil : selected }

  func body(content: Content) -> some View {
    content
      .onChange(of: openConversation?.threadRef) {
        let opened = openConversation
        Task { await model.open(opened) }
      }
      .task(id: syncURL) {
        if syncURL != nil { await model.watchConversations() }
      }
  }
}
