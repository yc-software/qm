import SwiftUI

struct WorkspaceContext: Decodable, Identifiable, Hashable {
  struct GroupMember: Decodable, Identifiable, Hashable {
    let principalId: String
    let displayName: String
    let avatarUrl: String?
    var id: String { principalId }
  }
  let scopeId: String
  let kind: String
  let name: String?
  let isPrivate: Bool?
  let sessionCount: Int
  var groupMembers: [GroupMember]? = nil
  var id: String { scopeId }
  private var scopeKind: ScopeKind? { ScopeKind(scopeId: scopeId) }
  var isPersonal: Bool { scopeKind == .personal }
  var icon: String {
    if isPersonal { return "person" }
    if scopeKind == .group { return "person.2" }
    if scopeKind == .channel { return "number" }
    return "folder"
  }
  var section: String { isPersonal ? "Personal" : "Shared" }
  var title: String {
    if isPersonal { return "Personal" }
    return sharedContextLabel(scopeId: scopeId, name: name) ?? name ?? "Shared workspace"
  }
}

struct WorkspaceContexts: Decodable { let contexts: [WorkspaceContext] }

extension String {
  var apiComponent: String {
    addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
  }
}

@MainActor @Observable
final class ContextsModel {
  let client: APIClient
  let user: String
  var contexts: [WorkspaceContext] = []
  var conversations: [String: [Conversation]] = [:]
  private(set) var nextCursors: [String: String] = [:]
  private(set) var loadingMore: String?
  var loaded = false
  var error: String?
  private let loader = LoadGuard()
  var loading: Bool { loader.loading }

  init(client: APIClient, user: String = "") {
    self.client = client
    self.user = user
  }

  func load() async {
    await loader.run {
      try await client.fetch("api/contexts") as WorkspaceContexts
    } apply: { result in
      contexts = result.contexts
      loaded = true
      error = nil
    } failed: {
      error = $0.localizedDescription
    }
  }

  func loadConversations(_ scopeId: String, more: Bool = false) async {
    let cursor = more ? nextCursors[scopeId] : nil
    guard !more || (cursor != nil && loadingMore == nil) else { return }
    if more { loadingMore = scopeId }
    defer { if more { loadingMore = nil } }
    do {
      let page: ConversationList = try await client.fetch(
        "api/sessions",
        query: [.init(name: "scope", value: scopeId)]
          + (cursor.map { [.init(name: "before", value: $0)] } ?? []))
      let loaded = more ? (conversations[scopeId] ?? []).filter { $0.localOnly != true } : []
      let known = Set(loaded.map(\.id))
      conversations[scopeId] = DraftStore.merging(
        loaded + page.sessions.filter { !known.contains($0.id) },
        account: client.baseURL.absoluteString + user
      ).filter { $0.scopeId == scopeId }
      nextCursors[scopeId] = page.nextCursor
    } catch is CancellationError {
    } catch {
      self.error = error.localizedDescription
    }
  }
}

struct ContextsView: View {
  let identity: Identity
  @State private var model: ContextsModel
  @State private var query = ""
  @State private var everything = false

  init(client: APIClient, identity: Identity) {
    self.identity = identity
    _model = State(initialValue: ContextsModel(client: client, user: identity.user))
  }

  private var visibleContexts: [WorkspaceContext] {
    model.contexts.filter {
      (everything || $0.isPersonal || $0.sessionCount > 0)
        && (query.isEmpty || $0.title.localizedCaseInsensitiveContains(query))
    }
  }

  var body: some View {
    QMList {
      QMPageHeading(title: "Contexts", subtitle: "Channels, group chats, and workspace settings.")
      if let error = model.error {
        Section {
          Text(error).foregroundStyle(.red)
          Button("Try again") { Task { await model.load() } }
        }
      }
      Picker("Show", selection: $everything) {
        Text("Active only").tag(false)
        Text("Everything").tag(true)
      }.pickerStyle(.segmented)
      ForEach(["Personal", "Shared"], id: \.self) { section in
        let contexts = visibleContexts.filter { $0.section == section }
        if !contexts.isEmpty {
          Section("\(section) · \(contexts.count)") {
            ForEach(contexts) { context in
              NavigationLink {
                ContextDetailView(model: model, original: context, identity: identity)
              } label: {
                HStack(spacing: 14) {
                  Image(systemName: context.icon)
                    .foregroundStyle(QMTheme.ink)
                  VStack(alignment: .leading, spacing: 6) {
                    Text(context.title).font(.headline)
                    Text(
                      "\(context.sessionCount) \(context.sessionCount == 1 ? "conversation" : "conversations")"
                    ).font(.caption).foregroundStyle(
                      .secondary)
                  }
                  if context.isPrivate == true { Image(systemName: "lock").font(.caption) }
                }.padding(.vertical, 8)
              }.listRowBackground(QMTheme.paper)
            }
          }
        }
      }
      if model.loading && !model.loaded && model.contexts.isEmpty && model.error == nil {
        NativeCollectionLoading(label: "Loading contexts", symbol: "rectangle.3.group")
      } else if visibleContexts.isEmpty && model.loaded && model.error == nil && !query.isEmpty {
        ContentUnavailableView {
          Label("No matching contexts", systemImage: "magnifyingglass")
        } description: {
          Text("Try another channel or group name.")
        } actions: {
          Button("Clear search") { query = "" }
        }
      } else if model.contexts.isEmpty && model.loaded && model.error == nil {
        ContentUnavailableView(
          "No contexts yet", systemImage: "rectangle.3.group",
          description: Text("Channels and group chats you share with QM appear here.")
        )
        .listRowBackground(QMTheme.paper)
      }
    }
    .scrollContentBackground(.hidden).background(QMTheme.paper)
    .navigationTitle("Contexts").navigationBarTitleDisplayMode(.inline).searchable(text: $query)
    .modifier(
      NativeCollectionRefresh(
        active: model.loading && (model.loaded || !model.contexts.isEmpty || model.error != nil),
        label: "Refreshing contexts")
    )
    .refreshable { await model.load() }.task { await model.load() }
  }
}

struct ContextDetailView: View {
  enum Resource: String, Identifiable {
    case files, apps, skills, crons, webhooks, model
    var id: String { rawValue }
  }
  @State private var selectedResource: Resource?

  let model: ContextsModel
  let original: WorkspaceContext
  let identity: Identity
  @State private var newConversation: Conversation?
  @State private var policy: ChannelPolicyModel?
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  init(model: ContextsModel, original: WorkspaceContext, identity: Identity) {
    self.model = model
    self.original = original
    self.identity = identity
    _policy = State(
      initialValue: ChannelPolicyModel(client: model.client, scopeId: original.scopeId))
  }

  private var context: WorkspaceContext {
    model.contexts.first { $0.id == original.id } ?? original
  }

  private var conversations: [Conversation] {
    sidebarConversations(model.conversations[context.scopeId] ?? []).filter {
      $0.archived != true
    }
  }

  private func resource(_ title: String, icon: String) -> some View {
    VStack(spacing: 9) {
      Image(systemName: icon).font(.system(size: 18, weight: .regular))
      Text(title).font(.caption.weight(.medium))
    }
    .frame(maxWidth: .infinity).padding(.vertical, 16)
    .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 12))
    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(QMTheme.border, lineWidth: 0.5))
  }

  var body: some View {
    QMList {
      QMPageHeading(
        title: context.title,
        subtitle:
          "\(context.sessionCount) \(context.sessionCount == 1 ? "conversation" : "conversations") · \(context.isPersonal ? "Your workspace" : "Shared workspace")"
      )
      resourceGrid
      if let error = model.error { Text(error).foregroundStyle(.red) }
      conversationsSection
      if let policy { ChannelPolicySection(model: policy) }
    }
    .scrollContentBackground(.hidden).background(QMTheme.paper)
    .navigationTitle(context.title).navigationBarTitleDisplayMode(.inline)
    .modifier(
      NativeCollectionRefresh(active: model.loading, label: "Refreshing context")
    )
    .task { await model.load() }
    .task { await model.loadConversations(context.scopeId) }
    .task { await policy?.load() }
    .refreshable {
      await model.load()
      await policy?.load()
    }
    .toolbar { toolbarContent }
    .navigationDestination(item: $selectedResource) { resource in
      resourceDestination(resource)
    }
    .navigationDestination(item: $newConversation) { conversation in
      ChatView(
        model: ChatModel(
          conversation: conversation, client: model.client, user: identity.user, knownSession: false
        ))
    }
  }

  private var resourceGrid: some View {
    LazyVGrid(
      columns: [
        GridItem(.adaptive(minimum: dynamicTypeSize.isAccessibilitySize ? 140 : 72), spacing: 10)
      ],
      spacing: 10
    ) {
      Button {
        selectedResource = .files
      } label: {
        resource("Files", icon: "doc.on.doc")
      }
      Button {
        selectedResource = .apps
      } label: {
        resource("Apps", icon: "square.stack.3d.up")
      }
      Button {
        selectedResource = .skills
      } label: {
        resource("Skills", icon: "shippingbox")
      }
      Button {
        selectedResource = .crons
      } label: {
        resource("Crons", icon: "clock")
      }
      Button {
        selectedResource = .webhooks
      } label: {
        resource("Webhooks", icon: "bolt.horizontal")
      }
      Button {
        selectedResource = .model
      } label: {
        resource("Model", icon: "slider.horizontal.3")
      }
    }.buttonStyle(.plain).listRowSeparator(.hidden)
  }

  private var conversationsSection: some View {
    Section("Conversations") {
      if conversations.isEmpty {
        Text("Start a conversation to put this workspace to work.")
          .foregroundStyle(.secondary).padding(.vertical, 16)
      }
      ForEach(conversations) { conversation in
        NavigationLink {
          ChatView(
            model: ChatModel(
              conversation: conversation, client: model.client, user: identity.user,
              knownSession: conversation.localOnly != true))
        } label: {
          NativeConversationRow(conversation: conversation, showsContext: false)
        }
      }
      if model.nextCursors[context.scopeId] != nil {
        Button {
          Task { await model.loadConversations(context.scopeId, more: true) }
        } label: {
          NativeActionLabel(
            title: "Load more", busyTitle: "Loading…",
            busy: model.loadingMore == context.scopeId
          )
          .frame(maxWidth: .infinity, minHeight: 44)
        }
        .disabled(model.loadingMore != nil)
      }
    }
  }

  @ToolbarContentBuilder
  private var toolbarContent: some ToolbarContent {
    ToolbarItemGroup {
      Button("New conversation", systemImage: "square.and.pencil") {
        newConversation = .draft(
          user: identity.user, scopeId: context.scopeId, channelName: context.title)
      }
    }
  }

  @ViewBuilder
  private func resourceDestination(_ resource: Resource) -> some View {
    switch resource {
    case .apps:
      NativeAppsView(
        client: model.client, user: identity.user, personalScope: identity.personalScope,
        scope: context.scopeId)
    case .files: NativeFilesView(client: model.client, scope: context.scopeId)
    case .skills:
      NativeSkillsView(
        client: model.client, personalScope: identity.personalScope, scope: context.scopeId)
    case .crons:
      NativeCronsView(client: model.client, user: identity.user, scope: context.scopeId)
    case .webhooks:
      NativeWebhooksView(client: model.client, user: identity.user, scope: context.scopeId)
    case .model: RuntimeControlsView(client: model.client, scopeID: context.scopeId)
    }
  }
}

enum NativeTriState: String, CaseIterable, Identifiable {
  case `default`, on, off
  var id: String { rawValue }

  init(_ value: Bool?) {
    switch value {
    case nil: self = .default
    case true?: self = .on
    case false?: self = .off
    }
  }

  var body: Any {
    switch self {
    case .default: NSNull()
    case .on: true
    case .off: false
    }
  }

  var label: String { rawValue.capitalized }
}

struct AmbientBot: Identifiable, Hashable, Decodable {
  let id: String
  let name: String?
  var on = false
  var label: String { name ?? "Unnamed bot" }

  private enum CodingKeys: String, CodingKey { case id, name }
}

struct AmbientPolicy: Decodable {
  struct TriggerBot: Decodable { let name: String? }
  let orders: String
  let bots: [String: TriggerBot]
  let otherBots: [AmbientBot]?
  let ambientEnabled: Bool?
  let updatedAt: Double

  var ledger: [AmbientBot] {
    bots.map { AmbientBot(id: $0.key, name: $0.value.name, on: true) }
      .sorted { $0.label.localizedStandardCompare($1.label) == .orderedAscending }
      + (otherBots ?? [])
  }
}

struct AmbientPolicyResponse: Decodable { let policy: AmbientPolicy }

struct ChannelHeaderPin: Decodable {
  let configured: Bool?
  var `default`: Bool?
}

@MainActor @Observable
final class ChannelPolicyModel {
  let client: APIClient
  let scopeId: String
  let supportsHeaderPin: Bool
  var orders = "" { didSet { if orders != oldValue { justSaved = false } } }
  var ambient = NativeTriState.default { didSet { if ambient != oldValue { justSaved = false } } }
  var bots: [AmbientBot] = [] { didSet { if bots != oldValue { justSaved = false } } }
  var newBotId = ""
  private(set) var saved: AmbientPolicy?
  private(set) var saving = false
  private(set) var error: String?
  private(set) var justSaved = false
  private(set) var headerPin: ChannelHeaderPin?
  private(set) var headerPinError: String?
  private(set) var updatingHeaderPin = false
  private let loader = LoadGuard()
  private let pinLoader = LoadGuard()

  init?(client: APIClient, scopeId: String) {
    guard let kind = ScopeKind(scopeId: scopeId), [.channel, .group].contains(kind) else {
      return nil
    }
    self.client = client
    self.scopeId = scopeId
    supportsHeaderPin = kind == .channel
  }

  var loaded: Bool { saved != nil }

  var dirty: Bool {
    guard let saved else { return false }
    return orders != saved.orders || ambient != NativeTriState(saved.ambientEnabled)
      || bots != saved.ledger
  }

  var headerPinState: NativeTriState { NativeTriState(headerPin?.configured) }
  var headerPinDefaultLabel: String { "Default (\(headerPin?.default == true ? "on" : "off"))" }

  private var policyPath: String { "api/contexts/\(scopeId.apiComponent)/ambient-policy" }

  func load() async {
    async let pin: Void = await loadHeaderPin()
    if !dirty {
      await loader.run {
        try await client.fetch(policyPath) as AmbientPolicyResponse
      } apply: { response in
        guard !dirty else { return }
        apply(response.policy)
        error = nil
      } failed: {
        error = $0.localizedDescription
      }
    }
    await pin
  }

  private func loadHeaderPin() async {
    guard supportsHeaderPin, !updatingHeaderPin else { return }
    await pinLoader.run {
      try await client.fetch(
        "api/channel-header-pin", query: [.init(name: "scopeId", value: scopeId)])
        as ChannelHeaderPin
    } apply: { pin in
      headerPin = pin
      headerPinError = nil
    } failed: {
      headerPinError = $0.localizedDescription
    }
  }

  private func apply(_ policy: AmbientPolicy) {
    orders = policy.orders
    ambient = NativeTriState(policy.ambientEnabled)
    bots = policy.ledger
    saved = policy
  }

  func addBot() {
    let id = newBotId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !id.isEmpty else { return }
    if let index = bots.firstIndex(where: { $0.id == id }) {
      bots[index].on = true
    } else {
      bots.append(AmbientBot(id: id, name: nil, on: true))
    }
    newBotId = ""
  }

  func save() async {
    guard !saving, let saved else { return }
    saving = true
    error = nil
    justSaved = false
    loader.cancel()
    defer { saving = false }
    let body: [String: Any] = [
      "orders": orders,
      "bots": Dictionary(
        uniqueKeysWithValues: bots.filter(\.on).map { ($0.id, $0.name.map { ["name": $0] } ?? [:]) }
      ),
      "ambientEnabled": ambient.body,
      "baseUpdatedAt": saved.updatedAt,
    ]
    do {
      let result: AmbientPolicyResponse = try await client.fetch(
        policyPath, body: body, method: "PUT")
      apply(result.policy)
      justSaved = true
    } catch { self.error = error.localizedDescription }
  }

  func setHeaderPin(_ state: NativeTriState) async {
    guard !updatingHeaderPin, state != headerPinState else { return }
    updatingHeaderPin = true
    headerPinError = nil
    pinLoader.cancel()
    defer { updatingHeaderPin = false }
    do {
      var updated: ChannelHeaderPin = try await client.fetch(
        "api/channel-header-pin", body: ["scopeId": scopeId, "on": state.body], method: "PUT")
      updated.default = updated.default ?? headerPin?.default
      headerPin = updated
    } catch { headerPinError = error.localizedDescription }
  }
}

struct ChannelPolicySection: View {
  @Bindable var model: ChannelPolicyModel

  var body: some View {
    Section("Agent behavior") {
      Group {
        VStack(alignment: .leading, spacing: 6) {
          Picker("Ambient behavior", selection: $model.ambient) {
            ForEach(NativeTriState.allCases) { state in
              Text(state == .default ? "Default (on when standing orders are set)" : state.label)
                .tag(state)
            }
          }
          Text(
            "When off, the agent never acts on overheard messages here; it only responds to direct @mentions. Default: on only when standing orders (or a trigger bot) are set below, otherwise mention-only."
          ).font(.caption).foregroundStyle(.secondary)
        }
        VStack(alignment: .leading, spacing: 6) {
          Text("Standing orders").font(.caption).foregroundStyle(.secondary)
          TextField(
            "For example: Flag anything that could delay the launch.", text: $model.orders,
            axis: .vertical
          ).lineLimit(3...10)
          Text(
            "Plain-language guidance for proactive work. Leave empty to respond only when addressed."
          )
          .font(.caption).foregroundStyle(.secondary)
        }
        VStack(alignment: .leading, spacing: 6) {
          Text("Automated posters").font(.caption).foregroundStyle(.secondary)
          Text(
            "Bot posts are context when a person speaks. Turn a bot on to let its posts wake the agent on their own."
          ).font(.caption).foregroundStyle(.secondary)
          if model.bots.isEmpty {
            Text("No bots have posted here recently.").foregroundStyle(.secondary)
          }
        }
        ForEach($model.bots) { $bot in
          Toggle(isOn: $bot.on) {
            VStack(alignment: .leading, spacing: 4) {
              Text(bot.label)
              Text(bot.id).font(.caption.monospaced()).foregroundStyle(.secondary)
            }
          }.accessibilityLabel("Let \(bot.label)'s posts wake the agent")
        }
        HStack {
          TextField("Slack bot ID, e.g. B0123456789", text: $model.newBotId)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
            .onSubmit { model.addBot() }
          Button("Add bot by ID") { model.addBot() }.buttonStyle(.borderless)
            .disabled(model.newBotId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      }.disabled(!model.loaded || model.saving)
      if model.loaded || model.error == nil {
        Button {
          Task { await model.save() }
        } label: {
          NativeActionLabel(title: "Save", busyTitle: "Saving…", busy: model.saving)
        }.disabled(!model.dirty || model.saving)
      } else {
        Button("Try again") { Task { await model.load() } }
      }
      if let error = model.error ?? model.headerPinError {
        Text(error).font(.caption).foregroundStyle(.red)
      } else {
        Text(model.justSaved ? "Saved" : model.loaded ? "" : "Loading…")
          .font(.caption).lineLimit(2, reservesSpace: true).foregroundStyle(.secondary)
      }
      if model.supportsHeaderPin {
        Picker(
          "Pinned header",
          selection: Binding(
            get: { model.headerPinState },
            set: { state in Task { await model.setHeaderPin(state) } })
        ) {
          ForEach(NativeTriState.allCases) { state in
            Text(state == .default ? model.headerPinDefaultLabel : state.label).tag(state)
          }
        }.disabled(model.headerPin == nil || model.updatingHeaderPin)
      }
    }
  }
}

struct DirectoryPerson: Decodable, Identifiable {
  let principalId: String
  let scopeId: String
  let displayName: String
  let type: String
  var avatarUrl: String? = nil
  var id: String { principalId }
}
struct DirectoryMatches: Decodable { let matches: [DirectoryPerson] }
