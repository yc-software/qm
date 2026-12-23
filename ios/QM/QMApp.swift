import SwiftUI

extension EnvironmentValues {
  @Entry var qmIdentity: Identity? = nil
  @Entry var qmSessionID: String? = nil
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
    case archived, setup
  }

  @State private var page = ShellPage.main

  @State private var homePath = NavigationPath()
  @State private var morePath = NavigationPath()
  @State private var search: NativeWorkspaceSearchModel?
  @FocusState private var searchFocused: Bool
  @Bindable var model: AppModel
  @State private var selectedConversation: Conversation?
  @State private var startedThread: String?
  @State private var showingConversations = false
  @AppStorage("appearance") private var appearance = "system"
  @AppStorage("webOnly") private var webOnly = false
  @AppStorage(AIConsent.key) private var aiConsent = AIConsent()
  @State private var rename: Conversation?
  @State private var renamedTitle = ""
  @State private var choosingWorkspace = false
  @State private var workspacePickerShown = false
  @State private var confirmingSignOut = false
  @Environment(\.scenePhase) private var phase
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.verticalSizeClass) private var verticalSizeClass

  private var narrowing: Bool {
    model.narrowing || model.webOnly != webOnly
  }

  private var visibleConversations: [Conversation] {
    model.visibleConversations(webOnly: webOnly)
  }

  private var home: some View {
    let contexts = Dictionary(uniqueKeysWithValues: model.contexts.map { ($0.scopeId, $0) })
    return NavigationStack(path: $homePath) {
      Group {
        if let identity = model.identity {
          ZStack {
            if let search, search.active {
              SearchView(model: search)
            } else {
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
                  conversations: visibleConversations, contexts: contexts,
                  selectedID: selectedConversation?.id, updatingIDs: model.updatingConversationIDs,
                  onOpen: open, actions: conversationActions
                )
                .id(model.client?.vault.account)
                loadMoreRow
                emptyState(identity)
                  .listRowBackground(QMTheme.sidebar)
                  .listRowSeparator(.hidden)
              }
              .listStyle(.plain)
              .listSectionSpacing(0)
              .listRowSpacing(0)
              .environment(\.defaultMinListRowHeight, 40)
            }
          }
          .frame(maxWidth: QMTheme.conversationWidth)
          .frame(maxWidth: .infinity)
          .scrollContentBackground(.hidden)
          .background(QMTheme.sidebar)
          .refreshable { await model.refresh() }
          .scrollDismissesKeyboard(.immediately)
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
          case .archived:
            archivedConversations
              .task { await model.select(.archived) }
              .onDisappear { Task { await model.select(.active) } }
          case .setup: NativeSetupView(client: client, identity: identity)
          }
        }
      }
      .navigationDestination(for: ConversationSearchHit.self) { hit in
        if let client = model.client, let identity = model.identity {
          NativeConversationDestination(
            client: client, user: identity.user, sessionID: hit.sessionId,
            initialSequence: hit.matchedTitle ? nil : hit.seq)
        }
      }
      .navigationDestination(for: ResourceSearchHit.self) { hit in
        if let client = model.client, let identity = model.identity {
          NativeResourceDestination(client: client, user: identity.user, hit: hit)
        }
      }
      .navigationDestination(for: SearchQuestion.self) { question in
        if let client = model.client, let identity = model.identity {
          ChatView(model: question.chat(client: client, user: identity.user))
        }
      }
    }
    // On the stack, not its root, so pushed pages also stay clear of the nav.
    .modifier(NavRoom(background: homePath.isEmpty ? QMTheme.sidebar : QMTheme.paper))
    .onChange(of: homePath.isEmpty) { searchFocused = false }
  }

  var body: some View {
    Group {
      if let recipients = model.identity?.recipients, let workspace = model.client?.baseURL,
        !aiConsent[workspace, recipients]
      {
        AIConsentScreen(workspace: workspace, recipients: recipients) { confirmingSignOut = true }
      } else {
        NativeConversationDrawer(
          isOpen: $showingConversations,
          hasSelection: model.identity != nil && model.client != nil,
          showsSidebarPage: !homePath.isEmpty
        ) {
          home
        } detail: {
          shell
        }
        .modifier(
          ShellChrome(
            model: model, showingConversations: $showingConversations, page: $page,
            blankChat: blankChat, onNew: newChat, onReselect: returnToFirstPage)
        )
      }
    }
    .environment(\.qmIdentity, model.identity)
    .environment(model)
    .alert(
      "Rename conversation",
      isPresented: Binding(get: { rename != nil }, set: { if !$0 { rename = nil } })
    ) {
      TextField("Title", text: $renamedTitle)
      Button("Cancel", role: .cancel) { rename = nil }
      Button("Save") {
        if let conversation = rename {
          Task { await model.update(conversation, patch: ["title": renamedTitle]) }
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
    .sheet(isPresented: $choosingWorkspace, onDismiss: { workspacePickerShown = false }) {
      WorkspacePicker(model: model).onAppear { workspacePickerShown = true }
    }
    .onOpenURL { model.openWorkspaceLink($0) }
    .alert(
      "Switch to \(model.linkedWorkspace?.host() ?? "this workspace")?",
      isPresented: Binding(
        get: { model.linkedWorkspace != nil }, set: { if !$0 { model.linkedWorkspace = nil } })
    ) {
      Button("Cancel", role: .cancel) { model.linkedWorkspace = nil }
      Button("Switch") {
        choosingWorkspace = false
        guard model.confirmLinkedWorkspace() else { return }
        Task { await model.signInOrRestore() }
      }
    } message: {
      Text(
        model.identity == nil || model.exploringDemo
          ? "QM will sign in to this workspace."
          : "You’ll stay signed in to your current workspace and can switch back anytime.")
    }
    .alert(
      "Continue as \(model.identity?.displayName ?? model.identity?.user ?? "this account")?",
      isPresented: Binding(
        get: { model.confirmingAccount && model.identity != nil && !workspacePickerShown },
        set: { if !$0 { model.confirmingAccount = false } })
    ) {
      Button("Not me", role: .cancel) { Task { await model.signInAsSomeoneElse() } }
      Button("Continue") {
        model.confirmingAccount = false
        Task { await model.load(refreshIdentity: false) }
      }
    } message: {
      Text(
        "You’re signed in to \(model.client?.baseURL.host() ?? "QM") with this account. If it isn’t yours, choose Not me to sign in again without your browser’s saved sign-ins."
      )
    }
    .confirmationDialog(
      "Sign out of QM?", isPresented: $confirmingSignOut, titleVisibility: .visible
    ) {
      Button("Sign out", role: .destructive) {
        returnToList()
        model.signOut()
      }
    } message: {
      Text("Signing out clears unsent drafts for this account on this device.")
    }
    .onChange(of: model.client?.vault.account) {
      page = .main
      returnToList()
    }
    .modifier(
      ConversationDrawerEffects(
        isOpen: $showingConversations, selected: selectedConversation,
        listVisible: homePath.isEmpty, phase: phase, model: model)
    )
    .task(id: webOnly) { await model.narrow(webOnly: webOnly) }
    .onChange(of: VoiceShortcutSession.shared.foregroundRequest, initial: true) { _, request in
      guard request != nil,
        VoiceShortcutSession.shared.call?.client.vault.account == model.client?.vault.account
      else { return }
      homePath = NavigationPath()
      showingConversations = false
      page = .voice
    }
    .onChange(of: aiConsent) { model.offerNotifications() }
    .onChange(of: model.notifiedConversation, initial: true) { _, conversation in
      guard let conversation else { return }
      model.notifiedConversation = nil
      open(conversation)
    }
    .onChange(of: model.client?.audioRefusal) { _, refusal in
      if refusal != nil { Task { await model.load() } }
    }
    .onChange(of: model.client?.hasSession) { _, hasSession in
      if hasSession == false {
        returnToList()
        model.resetAfterSessionLoss()
      }
    }
  }

  private func returnToFirstPage() {
    if showingConversations {
      homePath = NavigationPath()
    } else if page == .more {
      morePath = NavigationPath()
    }
  }

  private func returnToList() {
    selectedConversation = nil
    homePath = NavigationPath()
    morePath = NavigationPath()
    search = nil
    showingConversations = true
  }

  private func open(_ conversation: Conversation) {
    UIApplication.shared.sendAction(
      #selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    selectedConversation = conversation
    homePath = NavigationPath()
    page = .main
    showingConversations = false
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
      .buttonStyle(.bordered)
      .background(QMTheme.paper)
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
        let empty = ConversationEmptyState(filter: model.filter)
        ContentUnavailableView(
          empty.title, systemImage: empty.systemImage, description: Text(empty.description))
        if model.filter == .active, model.client != nil, !model.exploringDemo {
          NavigationLink("Set up QM", value: Page.setup)
        }
      }
    }
  }

  private func accountMenu(_ identity: Identity) -> some View {
    Menu {
      Text(identity.displayName ?? identity.user)
      NavigationLink("Archived conversations", value: Page.archived)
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
      Image(systemName: "gearshape").frame(width: 44, height: 44).contentShape(Rectangle())
    }
    .accessibilityLabel("Account and settings")
  }

  // The main screen: the open conversation or More, with a small nav underneath.
  @ViewBuilder
  private var shell: some View {
    if let client = model.client, let identity = model.identity {
      if page == .voice {
        NavigationStack {
          if let call = VoiceShortcutSession.shared.call,
            call.client.vault.account == client.vault.account
          {
            VoiceView(model: call, endsOnDisappear: false).id(ObjectIdentifier(call))
          } else {
            VoiceView(client: client)
          }
        }
        .modifier(NavRoom())
      } else if page == .more {
        NavigationStack(path: $morePath) { MoreGrid(identity: identity, client: client) }
          .modifier(NavRoom())
      } else if let conversation = selectedConversation {
        NavigationStack {
          ChatView(
            model: ChatModel(
              conversation: conversation, client: client, user: identity.user,
              knownSession: conversation.localOnly != true),
            onArchive: { showingConversations = true },
            onStart: { startedThread = conversation.threadRef })
        }
        .modifier(NavRoom())
        .id(conversation.id)
        .environment(\.scenePhase, homePath.isEmpty ? phase : .background)
      } else {
        QMTheme.paper.ignoresSafeArea()
          .task { selectedConversation = model.newConversation() }
      }
    }
  }

  private var blankChat: Bool {
    page == .main && selectedConversation?.localOnly == true
      && selectedConversation?.threadRef != startedThread
  }

  private func newChat() {
    // Already on a blank chat: just bring it back instead of doing nothing.
    if blankChat {
      showingConversations = false
    } else if let conversation = model.newConversation() {
      open(conversation)
    }
  }

  // Search and settings float in a glass pill; the list scrolls all the way up behind it.
  private func listHeader(_ identity: Identity) -> some View {
    HStack {
      if search == nil { Spacer() }
      HStack(spacing: 0) {
        if let search {
          Image(systemName: "magnifyingglass").frame(width: 44, height: 44)
            .accessibilityHidden(true)
          TextField(
            "Search your workspace", text: Bindable(search).query,
            prompt: Text("Search your workspace")
              .foregroundStyle(Color(uiColor: .secondaryLabel))
          )
          .font(.body).submitLabel(.search)
          .autocorrectionDisabled().textInputAutocapitalization(.never)
          .focused($searchFocused)
          .onAppear { searchFocused = search.query.isEmpty }
          Button {
            self.search = nil
          } label: {
            Image(systemName: "xmark").frame(width: 44, height: 44).contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel("Close search")
        } else {
          if !model.exploringDemo, let client = model.client {
            Button {
              search = NativeWorkspaceSearchModel(client: client)
            } label: {
              Image(systemName: "magnifyingglass").frame(width: 44, height: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Search")
          }
          accountMenu(identity)
        }
      }
      .font(.system(size: 18, weight: .medium))
      .foregroundStyle(QMTheme.ink)
      .padding(.horizontal, 4)
      .modifier(GlassPill())
    }
    .frame(maxWidth: search == nil ? .infinity : QMTheme.conversationWidth)
    .padding(.horizontal, 16)
    .modifier(WindowControlsRoom())
    .padding(.top, verticalSizeClass == .compact ? 24 : 0)
    .padding(.bottom, 4)
    .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: search == nil)
  }

  @ViewBuilder
  private var loadMoreRow: some View {
    if model.nextCursor != nil, !model.showingInitialConversationLoad {
      Button {
        Task { await model.loadMore() }
      } label: {
        NativeActionLabel(title: "Load more", busyTitle: "Loading…", busy: model.loadingMore)
          .frame(maxWidth: .infinity, minHeight: 44)
      }
      .disabled(model.loadingMore)
      .listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 0, trailing: 20))
      .listRowSeparator(.hidden)
      .listRowBackground(QMTheme.sidebar)
    }
  }

  private var archivedConversations: some View {
    let contexts = Dictionary(uniqueKeysWithValues: model.contexts.map { ($0.scopeId, $0) })
    return QMList {
      if model.showingInitialConversationLoad {
        NativeConversationListLoading()
          .listRowSeparator(.hidden)
      }
      ForEach(
        sidebarConversations(model.conversations).filter { $0.archived == true }
      ) { conversation in
        Button {
          open(conversation)
        } label: {
          NativeConversationRow(
            conversation: conversation,
            contextTitle: contexts[conversation.scopeId].flatMap { $0.isPersonal ? nil : $0.title },
            updating: model.updatingConversationIDs.contains(conversation.id))
        }
        .contextMenu { conversationActions(conversation) }
        .swipeActions { conversationActions(conversation) }
      }
    }
    .navigationTitle("Archived conversations")
    .safeAreaInset(edge: .bottom) { ConversationErrorBanner(model: model) }
    .refreshable { await model.load() }
    .overlay {
      if !model.showingInitialConversationLoad, model.error == nil,
        !sidebarConversations(model.conversations).contains(where: {
          $0.archived == true
        })
      {
        ContentUnavailableView("No archived conversations", systemImage: "archivebox")
      }
    }
  }

  @ViewBuilder
  private func conversationActions(_ conversation: Conversation) -> some View {
    if conversation.localOnly != true {
      Button(conversation.pinned == true ? "Unpin" : "Pin", systemImage: "pin") {
        Task {
          await model.update(conversation, patch: ["pinned": conversation.pinned != true])
        }
      }
      .tint(Color(white: 0.55))
      .disabled(model.updatingConversationIDs.contains(conversation.id))
      Button("Rename", systemImage: "pencil") {
        renamedTitle = conversation.label
        rename = conversation
      }
      .tint(Color(white: 0.42))
      .disabled(model.updatingConversationIDs.contains(conversation.id))
      Button(
        conversation.archived == true ? "Restore" : "Archive", systemImage: "archivebox"
      ) {
        Task {
          await model.update(conversation, patch: ["archived": conversation.archived != true])
        }
      }
      .tint(QMTheme.navy)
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
          Text(error).font(.footnote).frame(maxWidth: .infinity, alignment: .leading)
          Button {
            Task { await model.restore() }
          } label: {
            NativeActionLabel(title: "Reload", busyTitle: "Loading…", busy: model.loading)
              .frame(minHeight: 44).contentShape(Rectangle())
          }.disabled(model.loading)
        }
        .padding(.horizontal, 16).padding(.vertical, 6)
        .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 16))
        .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(QMTheme.border) }
        .frame(maxWidth: QMTheme.conversationWidth)
        .padding(.horizontal, 16).padding(.bottom, 8)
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
  let listVisible: Bool
  let phase: ScenePhase
  let model: AppModel

  private var syncAccount: String? {
    guard phase == .active, isOpen, listVisible, model.client?.hasSession == true else {
      return nil
    }
    return model.client?.vault.account
  }

  private var openConversation: Conversation? { isOpen ? nil : selected }

  func body(content: Content) -> some View {
    content
      .onChange(of: openConversation?.threadRef) { model.open(openConversation) }
      .task(id: syncAccount) {
        if syncAccount != nil { await model.watchConversations() }
      }
  }
}
