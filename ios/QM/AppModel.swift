import Network
import SwiftUI
import os

@MainActor @Observable
final class AppModel {
  private(set) var client: APIClient? {
    didSet { appPins = client.map(AppPinsModel.init) }
  }
  private(set) var appPins: AppPinsModel?
  var identity: Identity?
  var conversations: [Conversation] = []
  var contexts: [WorkspaceContext] = []
  private var contextsLoaded = false
  var error: String?
  var loading = false
  private(set) var webOnly = false
  private(set) var narrowing = false
  private(set) var nextCursor: String?
  private(set) var loadingMore = false
  private(set) var openThread: String?
  private(set) var hasLoadedConversations = false
  private(set) var updatingConversationIDs = Set<String>()
  var pushToken: String?
  var linkedWorkspace: URL?
  var requestedConversation: RequestedConversation?
  var linkError: String?
  private var pendingLink: (origin: URL, link: ConversationLink)?
  private(set) var meetingsEnabled: Bool?
  private(set) var startedConversation: Conversation?
  private var pushAccount: String?
  var showingInitialConversationLoad: Bool {
    loading && !hasLoadedConversations && conversations.isEmpty && error == nil
  }
  private let signIn = SignIn()
  private var cleanedAccount: String?
  private let defaults: UserDefaults
  private var loadRevision = UUID()
  private var pageRevision = UUID()
  private var paged = false
  private var leftThreads = Set<String>()
  private var scheduledRefresh: Task<Void, Never>?
  private var lastRefresh = ContinuousClock.now

  init(
    defaults: UserDefaults = .standard, configuredURL: String? = nil,
    configuration: URLSessionConfiguration = .ephemeral
  ) {
    self.defaults = defaults
    let raw =
      defaults.string(forKey: "workspaceOrigin") ?? configuredURL
      ?? (Bundle.main.object(forInfoDictionaryKey: "QMBaseURL") as? String ?? "")
    if let url = Self.workspaceURL(raw) {
      client = APIClient(baseURL: url, configuration: configuration)
    } else {
      client = nil
    }
    appPins = client.map(AppPinsModel.init)
  }

  func selectWorkspace(_ raw: String) throws {
    guard let url = Self.workspaceURL(raw) else {
      throw QMError.message("That isn’t a valid workspace address. \(Self.workspaceAddressHint)")
    }
    if url == client?.baseURL { return }
    signOut()
    client = APIClient(baseURL: url)
    defaults.set(url.absoluteString, forKey: "workspaceOrigin")
  }

  func openLink(_ url: URL) {
    if url.scheme == "qm", url.host == "workspace" { return openWorkspaceLink(url) }
    let opened: (origin: URL?, link: ConversationLink)
    do {
      guard let found = try ConversationLink.opened(by: url) else { return }
      opened = found
    } catch {
      linkError = error.localizedDescription
      return
    }
    guard let target = opened.origin ?? client?.baseURL else {
      linkError = "Choose a workspace, then open the link again."
      return
    }
    pendingLink = (target, opened.link)
    if target == client?.baseURL {
      openPendingLink()
    } else {
      linkedWorkspace = target
    }
  }

  private func openPendingLink() {
    guard let pending = pendingLink, pending.origin == client?.baseURL, identity != nil else {
      return
    }
    pendingLink = nil
    Task { await openConversation(pending.link.id, sequence: pending.link.sequence) }
  }

  func openConversation(_ sessionID: String, sequence: Int? = nil) async {
    if let known = conversations.first(where: { $0.id == sessionID }) {
      requestedConversation = .init(conversation: known, sequence: sequence)
      return
    }
    guard let client else { return }
    do {
      let response: ConversationUpdate = try await client.fetch(
        "api/sessions/row", query: [.init(name: "id", value: sessionID)])
      requestedConversation = .init(conversation: response.session, sequence: sequence)
    } catch {
      Log.background.failure("Opening a linked conversation", error)
      linkError = error.localizedDescription
    }
  }

  func dismissLinkedWorkspace() {
    linkedWorkspace = nil
    pendingLink = nil
  }

  private func openWorkspaceLink(_ link: URL) {
    guard link.scheme == "qm", link.host == "workspace" else { return }
    pendingLink = nil
    guard link.path.isEmpty, link.fragment == nil,
      let items = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems,
      items.count == 1, items[0].name == "origin",
      let origin = items[0].value.flatMap(Self.workspaceURL)
    else {
      error = "This link doesn’t point to a valid QM workspace."
      return
    }
    linkedWorkspace = origin == client?.baseURL ? nil : origin
  }

  func confirmLinkedWorkspace() -> Bool {
    guard let origin = linkedWorkspace else { return false }
    linkedWorkspace = nil
    do {
      try selectWorkspace(origin.absoluteString)
      return true
    } catch {
      self.error = error.localizedDescription
      return false
    }
  }

  static func workspaceURL(_ raw: String) -> URL? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let input = workspaceInputWithScheme(trimmed)
    guard var parts = URLComponents(string: input) else { return nil }
    parts.scheme = parts.scheme?.lowercased()
    parts.host = parts.host?.lowercased()
    guard let candidate = parts.url, allowedURL(candidate) else { return nil }
    parts.path = ""
    if (parts.scheme == "https" && parts.port == 443)
      || (parts.scheme == "http" && parts.port == 80)
    {
      parts.port = nil
    }
    return parts.url
  }

  static func allowedURL(_ url: URL) -> Bool {
    guard url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
      url.path.isEmpty || url.path == "/", let host = url.host, !host.isEmpty
    else { return false }
    if url.scheme == "https" { return true }
    #if DEBUG
      return url.scheme == "http" && isLocalDevelopmentHost(host)
    #else
      return false
    #endif
  }

  static var workspaceAddressHint: String {
    #if DEBUG
      "Use HTTPS for hosted workspaces; local development addresses may use HTTP."
    #else
      "Use the HTTPS origin without a path or sign-in details."
    #endif
  }

  private static func workspaceInputWithScheme(_ input: String) -> String {
    guard !input.contains("://") else { return input }
    return "https://\(input)"
  }

  private static func isLocalDevelopmentHost(_ rawHost: String) -> Bool {
    let host = rawHost.lowercased().trimmingCharacters(
      in: CharacterSet(charactersIn: "[]"))
    if host == "localhost" || host == "::1" || host.hasSuffix(".local") { return true }
    if let address = IPv6Address(host) {
      let bytes = address.rawValue
      return address == .loopback || bytes[0] & 0xfe == 0xfc
        || (bytes[0] == 0xfe && bytes[1] & 0xc0 == 0x80)
    }
    guard let address = IPv4Address(host) else { return false }
    let octets = address.rawValue
    return octets[0] == 10 || octets[0] == 127
      || (octets[0] == 172 && (16...31).contains(octets[1]))
      || (octets[0] == 192 && octets[1] == 168)
      || (octets[0] == 169 && octets[1] == 254)
  }

  func restore() async {
    guard client?.hasSession == true else { return }
    await load()
  }

  func signInOrRestore() async {
    if client?.hasSession == true {
      await restore()
    } else {
      await authenticate()
    }
  }

  func watchConversations(retry: Duration = .seconds(5)) async {
    guard let client else { return }
    let generation = client.generation
    var refreshContext = true
    while !Task.isCancelled, self.client === client, client.generation == generation,
      client.hasSession
    {
      var opened = false
      do {
        try await client.events(
          "api/deliveries/events",
          onOpen: {
            opened = true
            await self.load(refreshIdentity: false, refreshContexts: refreshContext)
            refreshContext = false
          },
          onEvent: { event in
            self.receive(event)
            return false
          })
      } catch is CancellationError {
        return
      } catch QMError.signedOut {
        return resetAfterSessionLoss()
      } catch {
        Log.background.failure("Watching conversation updates", error)
        if !opened, !loading {
          await load(refreshIdentity: false, refreshContexts: refreshContext)
        }
      }
      do { try await Task.sleep(for: retry) } catch { return }
    }
  }

  private struct SessionState: Decodable {
    let threadRef: String
    let state: String
  }

  func receive(_ event: ServerEvent) {
    switch event.name {
    case "session_state":
      do {
        apply(try JSONDecoder().decode(SessionState.self, from: event.data))
      } catch {
        Log.decoding.failure("Decoding a conversation state change", error)
      }
    case "delivery", "session_state_resync": scheduleRefresh()
    default: break
    }
  }

  private func apply(_ change: SessionState) {
    guard ["working", "awaiting_approval", "idle"].contains(change.state) else {
      if change.state == "metadata" { scheduleRefresh() }
      return
    }
    guard let index = conversations.firstIndex(where: { $0.threadRef == change.threadRef }) else {
      return scheduleRefresh()
    }
    conversations[index].working = change.state == "working"
    conversations[index].awaitingInput = change.state == "awaiting_approval"
    if change.state == "idle" || conversations[index].isSubagent { scheduleRefresh() }
  }

  private func scheduleRefresh() {
    guard scheduledRefresh == nil, let client else { return }
    let generation = client.generation
    scheduledRefresh = Task {
      do { try await Task.sleep(until: lastRefresh + .seconds(2)) } catch { return }
      scheduledRefresh = nil
      lastRefresh = .now
      guard self.client === client, client.generation == generation else { return }
      await load(refreshIdentity: false)
    }
  }

  func adopt(_ conversation: Conversation) {
    guard conversation.localOnly != true, !conversation.isSubagent else { return }
    startedConversation = conversation
    conversations.removeAll { $0.threadRef == conversation.threadRef }
    let index = conversations.firstIndex { $0.activityAt <= conversation.activityAt }
    conversations.insert(conversation, at: index ?? conversations.endIndex)
  }

  func authenticate() async {
    guard let client, !loading else { return }
    let generation = client.generation
    loading = true
    error = nil
    do {
      try await signIn.authenticate(client: client)
      guard self.client === client, client.generation == generation else { return }
      loading = false
      await load()
    } catch is CancellationError {
      guard self.client === client, client.generation == generation else { return }
      loading = false
    } catch {
      guard self.client === client, client.generation == generation else { return }
      self.error = error.localizedDescription
      loading = false
    }
  }

  func load(refreshIdentity: Bool = true, refreshContexts: Bool = false) async {
    guard let client else { return }
    let current = client.generation
    let revision = UUID()
    loadRevision = revision
    loading = true
    defer { if loadRevision == revision { loading = false } }
    do {
      async let fetchedList: ConversationList = client.fetch("api/sessions", query: listQuery)
      if refreshIdentity || refreshContexts { contextsLoaded = false }
      async let fetchedContexts: WorkspaceContexts? =
        !contextsLoaded
        ? client.fetch("api/contexts") : nil
      let checksMeetings = refreshIdentity || meetingsEnabled == nil
      async let fetchedMeetings: MeetingsAvailability? =
        checksMeetings ? client.fetch("api/meetings") : nil
      let user: Identity
      if !refreshIdentity, let identity {
        user = identity
      } else {
        user = try await client.fetch("me")
      }
      guard self.client === client, current == client.generation, loadRevision == revision else {
        return
      }
      let account = client.baseURL.absoluteString + user.user
      if cleanedAccount != account {
        try DraftStore.settleUnsent(account, personalScope: user.personalScope)
        try DraftStore.pruneAttachments(account)
        cleanedAccount = account
      }
      guard self.client === client, current == client.generation, loadRevision == revision else {
        return
      }
      identity = user
      if user.permissions?.contains("push") == true, pushAccount != account {
        pushAccount = account
        Task { await requestPushNotifications() }
      }
      let list = try await fetchedList
      guard self.client === client, current == client.generation, loadRevision == revision else {
        return
      }
      conversations = DraftStore.merging(firstPage(list), account: account)
      error = nil
      hasLoadedConversations = true
      openPendingLink()
      do {
        if let meetings = try await fetchedMeetings, self.client === client,
          current == client.generation
        {
          meetingsEnabled = meetings.enabled
        }
      } catch is CancellationError {
      } catch { Log.background.failure("Checking whether meetings are on", error) }
      if let result = try await fetchedContexts {
        guard self.client === client, current == client.generation, loadRevision == revision else {
          return
        }
        contexts = result.contexts
        contextsLoaded = true
      }
      error = nil
      let left = leftThreads
      leftThreads = []
      await markRead(left)
    } catch is CancellationError {
    } catch {
      guard !Task.isCancelled, self.client === client, loadRevision == revision,
        current == client.generation || !client.hasSession
      else { return }
      self.error = error.localizedDescription
      if case QMError.signedOut = error {
        resetAfterSessionLoss()
      }
    }
  }

  func visibleConversations(webOnly: Bool) -> [Conversation] {
    sidebarConversations(conversations).filter {
      (!webOnly || $0.surface == "web") && !(meetingsEnabled == true && $0.meetingId != nil)
    }
  }

  private var listQuery: [URLQueryItem] {
    webOnly ? [URLQueryItem(name: "surface", value: "web")] : []
  }

  func narrow(webOnly: Bool) async {
    guard webOnly != self.webOnly else { return }
    self.webOnly = webOnly
    resetPaging()
    nextCursor = nil
    narrowing = true
    await load(refreshIdentity: false)
    if webOnly == self.webOnly { narrowing = false }
  }

  private func firstPage(_ list: ConversationList) -> [Conversation] {
    guard paged, list.nextCursor != nil, let floor = list.sessions.last?.activityAt else {
      paged = false
      nextCursor = list.nextCursor
      return list.sessions
    }
    let servedIDs = Set(list.sessions.map(\.id))
    return list.sessions
      + conversations.filter { row in
        !servedIDs.contains(row.id) && row.localOnly != true && row.archived != true
          && row.pinned != true && row.activityAt <= floor
      }
  }

  private func resetPaging() {
    pageRevision = UUID()
    paged = false
    loadingMore = false
  }

  func refresh() async {
    resetPaging()
    await load()
  }

  func loadMore() async {
    guard let client, let identity, let cursor = nextCursor, !loadingMore else { return }
    let generation = client.generation
    let revision = pageRevision
    loadingMore = true
    defer { if self.client === client, pageRevision == revision { loadingMore = false } }
    do {
      let page: ConversationList = try await client.fetch(
        "api/sessions", query: listQuery + [URLQueryItem(name: "before", value: cursor)])
      guard self.client === client, client.generation == generation, pageRevision == revision
      else { return }
      let loaded = conversations.filter { $0.localOnly != true }
      let known = Set(loaded.map(\.id))
      let older = page.sessions.filter { !known.contains($0.id) }
      conversations = DraftStore.merging(
        loaded + older, account: client.baseURL.absoluteString + identity.user)
      nextCursor = page.nextCursor
      paged = true
    } catch QMError.signedOut {
      if self.client === client { resetAfterSessionLoss() }
    } catch is CancellationError {
    } catch {
      guard self.client === client, client.generation == generation, pageRevision == revision
      else { return }
      self.error = error.localizedDescription
    }
  }

  static func apply(_ patch: [String: Any], to row: inout Conversation) {
    if let pinned = patch["pinned"] as? Bool { row.pinned = pinned }
    if let archived = patch["archived"] as? Bool { row.archived = archived }
    if let unread = patch["unread"] as? Bool {
      row.unread = unread
      if !unread { row.mentions = nil }
    }
    if patch.keys.contains("title") { row.title = patch["title"] as? String }
    if patch.keys.contains("color") { row.color = patch["color"] as? String }
  }

  @discardableResult
  func update(_ conversation: Conversation, patch: [String: Any]) async -> Bool {
    guard let client, conversation.localOnly != true,
      updatingConversationIDs.insert(conversation.id).inserted
    else { return false }
    let generation = client.generation
    defer {
      if self.client === client, client.generation == generation {
        updatingConversationIDs.remove(conversation.id)
      }
    }
    let original = conversations.first { $0.id == conversation.id }
    var patched = original ?? conversation
    Self.apply(patch, to: &patched)
    if original != nil { replace(patched) } else if patched.archived != true { adopt(patched) }
    do {
      let updated: ConversationUpdate = try await client.fetch(
        "api/sessions/\(conversation.id)", body: patch)
      guard self.client === client, client.generation == generation else { return false }
      var resolved = conversations.first { $0.id == conversation.id } ?? patched
      resolved.title = updated.session.title
      resolved.pinned = updated.session.pinned
      resolved.archived = updated.session.archived
      resolved.color = updated.session.color
      resolved.unread = updated.session.unread
      resolved.mentions = updated.session.mentions
      replace(resolved)
      return true
    } catch QMError.signedOut {
      if self.client === client { resetAfterSessionLoss() }
    } catch is CancellationError {
    } catch {
      guard self.client === client, client.generation == generation else { return false }
      Log.background.failure("Updating a conversation", error)
      self.error = error.localizedDescription
      await load(refreshIdentity: false)
    }
    return false
  }

  private func replace(_ row: Conversation) {
    guard let index = conversations.firstIndex(where: { $0.id == row.id }) else { return }
    conversations[index] = row
  }

  func refreshTitle(_ conversation: Conversation) async -> String? {
    guard let client else { return nil }
    struct Refreshed: Decodable { let title: String? }
    do {
      let refreshed: Refreshed = try await client.fetch(
        "api/sessions/\(conversation.id)/title", body: [:])
      guard let title = refreshed.title, conversation.label == conversation.defaultTitle else {
        return nil
      }
      if let index = conversations.firstIndex(where: { $0.id == conversation.id }) {
        conversations[index].title = title
      }
      return title
    } catch {
      Log.background.failure("Refreshing a conversation title", error)
      self.error = error.localizedDescription
      return nil
    }
  }

  func open(_ conversation: Conversation?) async {
    if let left = openThread, left != conversation?.threadRef { leftThreads.insert(left) }
    openThread = conversation?.threadRef
    if let openThread { await markRead([openThread]) }
  }

  func left(_ threadRef: String) {
    leftThreads.insert(threadRef)
  }

  private func markRead(_ threads: Set<String>) async {
    guard let client else { return }
    var ids: [String] = []
    for index in conversations.indices
    where conversations[index].unread == true && threads.contains(conversations[index].threadRef) {
      conversations[index].unread = false
      conversations[index].mentions = nil
      ids.append(conversations[index].id)
    }
    let generation = client.generation
    await withTaskGroup(of: Void.self) { group in
      for id in ids {
        group.addTask { await self.markRead(id, client: client, generation: generation) }
      }
    }
  }

  private func markRead(_ id: String, client: APIClient, generation: UUID) async {
    guard client.generation == generation else { return }
    do {
      let _: ConversationUpdate = try await client.fetch(
        "api/sessions/\(id)", body: ["unread": false])
    } catch { Log.background.failure("Marking a conversation read", error) }
  }

  func newConversation() -> Conversation? {
    identity.map { .draft(user: $0.user, scopeId: $0.personalScope) }
  }

  func signOut() {
    signIn.cancel()
    if let client, let pushToken {
      client.sendDetached(
        "api/push/device", query: [.init(name: "token", value: pushToken)], method: "DELETE")
    }
    if let client, let identity {
      DraftStore.removeAccount(client.baseURL.absoluteString + identity.user)
    }
    client?.signOut()
    resetAfterSessionLoss()
    error = nil
  }

  func resetAfterSessionLoss() {
    guard client?.hasSession != true else { return }
    scheduledRefresh?.cancel()
    scheduledRefresh = nil
    loadRevision = UUID()
    resetPaging()
    loading = false
    cleanedAccount = nil
    pushAccount = nil
    identity = nil
    conversations = []
    nextCursor = nil
    openThread = nil
    leftThreads = []
    contexts = []
    contextsLoaded = false
    meetingsEnabled = nil
    hasLoadedConversations = false
    updatingConversationIDs = []
  }
}
