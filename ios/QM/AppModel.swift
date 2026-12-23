import Network
import SwiftUI
import os

extension ConversationFilter {
  var query: [URLQueryItem] {
    self == .active ? [] : [URLQueryItem(name: "status", value: rawValue.lowercased())]
  }
}

extension Conversation {
  var tracksUnread: Bool { surface == "web" }
}

@MainActor @Observable
final class AppModel {
  private(set) var client: APIClient?
  private(set) var accounts: [SavedAccount]
  var identity: Identity?
  var conversations: [Conversation] = []
  var contexts: [WorkspaceContext] = []
  private var contextsLoaded = false
  var error: String?
  var loading = false
  private(set) var filter = ConversationFilter.active
  private(set) var webOnly = false
  private(set) var narrowing = false
  private(set) var nextCursor: String?
  private(set) var loadingMore = false
  private(set) var openThread: String?
  private(set) var hasLoadedConversations = false
  private(set) var updatingConversationIDs = Set<String>()
  var pushToken: String?
  var linkedWorkspace: URL?
  var confirmingAccount = false
  var notifiedConversation: Conversation?
  private var pushAccount: String?
  private var accountBeforeAdding: String?
  var showingInitialConversationLoad: Bool {
    loading && !hasLoadedConversations && conversations.isEmpty && error == nil
  }
  private let signIn: SignIn
  private var cleanedAccount: String?
  private let defaults: UserDefaults
  private let configuredURL: String?
  private let configuration: URLSessionConfiguration
  private var loadRevision = UUID()
  private var pageRevision = UUID()
  private var paged = false

  init(
    defaults: UserDefaults = .standard, configuredURL: String? = nil,
    configuration: URLSessionConfiguration = .ephemeral, signIn: SignIn = SignIn()
  ) {
    self.signIn = signIn
    self.defaults = defaults
    self.configuredURL = configuredURL
    self.configuration = configuration
    accounts = SavedAccount.load(from: defaults)
    client = savedWorkspace()
    applyManagedConfiguration()
  }

  func applyManagedConfiguration() {
    let managed =
      defaults.dictionary(forKey: "com.apple.configuration.managed")?["WorkspaceURL"] as? String
    guard managed != defaults.string(forKey: "managedWorkspace") else { return }
    defaults.set(managed, forKey: "managedWorkspace")
    guard let managed, !managed.isEmpty else { return }
    guard let url = Self.workspaceURL(managed) else {
      error =
        "Your organization set a workspace address that isn’t valid: \(managed). \(Self.workspaceAddressHint)"
      return
    }
    guard url != client?.baseURL else { return }
    if client?.hasSession == true {
      linkedWorkspace = url
    } else {
      open(url)
    }
  }

  private func savedWorkspace() -> APIClient? {
    Self.savedWorkspace(defaults: defaults, configuredURL: configuredURL).map(savedClient)
  }

  static func savedWorkspace(defaults: UserDefaults, configuredURL: String? = nil)
    -> SavedAccount?
  {
    let raw =
      defaults.string(forKey: "workspaceOrigin") ?? configuredURL
      ?? (Bundle.main.object(forInfoDictionaryKey: "QMBaseURL") as? String ?? "")
    guard let url = workspaceURL(raw) ?? signedInWorkspace(defaults: defaults) else { return nil }
    let account = defaults.string(forKey: "workspaceAccount").flatMap {
      $0.hasPrefix(url.absoluteString + "#") ? $0 : nil
    }
    return SavedAccount(id: account ?? url.absoluteString, origin: url)
  }

  private static func signedInWorkspace(defaults: UserDefaults) -> URL? {
    let workspace = SessionVault.accounts().lazy.compactMap(workspaceURL).first
    if let workspace { defaults.set(workspace.absoluteString, forKey: "workspaceOrigin") }
    return workspace
  }

  var exploringDemo: Bool { client?.baseURL == DemoWorkspace.origin }

  func exploreDemo() async {
    guard !loading else { return }
    signIn.cancel()
    DemoWorkspace.reset()
    DraftStore.removeAccount(DemoWorkspace.origin.absoluteString + DemoWorkspace.user)
    let demo = APIClient(
      baseURL: DemoWorkspace.origin, configuration: DemoWorkspace.configuration)
    do { try demo.saveSession(DemoWorkspace.user) } catch {
      self.error = error.localizedDescription
      return
    }
    client = demo
    error = nil
    await load()
  }

  func selectWorkspace(_ raw: String) throws {
    guard let url = Self.workspaceURL(raw) else {
      throw QMError.message("That isn’t a valid workspace address. \(Self.workspaceAddressHint)")
    }
    if url == client?.baseURL { return }
    open(url)
  }

  private func open(_ url: URL) {
    activate(
      APIClient(
        baseURL: url, configuration: configuration,
        account: accounts.first { $0.origin == url }?.id))
  }

  func switchAccount(_ account: SavedAccount) {
    guard account.id != client?.vault.account else { return }
    activate(savedClient(account))
  }

  func savedClient(_ account: SavedAccount) -> APIClient {
    APIClient(baseURL: account.origin, configuration: configuration, account: account.id)
  }

  func addAccount() async throws -> Bool {
    guard let current = client, !loading, !exploringDemo else { return false }
    let added = APIClient(
      baseURL: current.baseURL, configuration: configuration,
      account: "\(current.baseURL.absoluteString)#\(UUID().uuidString)")
    do {
      try await signIn.authenticate(client: added)
    } catch is CancellationError {
      return false
    }
    guard client === current else {
      added.signOut()
      return false
    }
    activate(added)
    rememberAccount()
    accountBeforeAdding = current.vault.account
    confirmingAccount = true
    return true
  }

  private func activate(_ next: APIClient) {
    rememberAccount()
    signIn.cancel()
    if exploringDemo { client?.signOut() } else { client?.invalidate() }
    client = next
    clearAccount()
    error = nil
    defaults.set(next.baseURL.absoluteString, forKey: "workspaceOrigin")
    defaults.set(next.vault.account, forKey: "workspaceAccount")
  }

  private func rememberAccount() {
    guard let client, client.hasSession, !exploringDemo else { return }
    let id = client.vault.account
    var account =
      accounts.first { $0.id == id } ?? SavedAccount(id: id, origin: client.baseURL)
    var remembered = accounts
    if let identity {
      account.user = identity.user
      account.name = identity.displayName
      account.company = identity.companyName
      remembered.removeAll { other in
        guard other.id != id, other.origin == account.origin, other.user == identity.user
        else { return false }
        SessionVault(account: other.id).delete()
        return true
      }
    }
    if let index = remembered.firstIndex(where: { $0.id == id }) {
      remembered[index] = account
    } else {
      remembered.append(account)
    }
    saveAccounts(remembered)
  }

  private func saveAccounts(_ next: [SavedAccount]) {
    guard next != accounts else { return }
    accounts = next
    SavedAccount.save(next, to: defaults)
  }

  func openWorkspaceLink(_ link: URL) {
    guard link.scheme == "qm", link.host == "workspace" else { return }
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
    if ["/ios", "/ios/"].contains(parts.path) { parts.path = "" }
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
      url.path.isEmpty || url.path == "/", let host = url.host, !host.isEmpty,
      host != DemoWorkspace.origin.host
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
      "Enter only the address, like qm.example.com."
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

  func watchConversations(interval: Duration = .seconds(5)) async {
    guard let client else { return }
    let generation = client.generation
    var refreshContext = true
    while !Task.isCancelled, self.client === client, client.generation == generation,
      client.hasSession
    {
      if !loading {
        await load(refreshIdentity: false, refreshContexts: refreshContext)
        refreshContext = false
      }
      do { try await Task.sleep(for: interval) } catch { return }
    }
  }

  func signInAsSomeoneElse() async {
    let previous = accounts.first { $0.id == accountBeforeAdding }
    signOut()
    guard let previous else { return await authenticate(ephemeral: true) }
    switchAccount(previous)
    do {
      if try await addAccount() { await load() }
    } catch { self.error = error.localizedDescription }
  }

  func authenticate(ephemeral: Bool = false) async {
    guard let client, !loading else { return }
    let generation = client.generation
    loading = true
    error = nil
    do {
      try await signIn.authenticate(client: client, ephemeral: ephemeral)
      guard self.client === client, client.generation == generation else { return }
      confirmingAccount = true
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
        try DraftStore.pruneAttachments(account)
        cleanedAccount = account
      }
      guard self.client === client, current == client.generation, loadRevision == revision else {
        return
      }
      identity = user
      if !confirmingAccount {
        rememberAccount()
        offerNotifications()
      }
      let list = try await fetchedList
      guard self.client === client, current == client.generation, loadRevision == revision else {
        return
      }
      conversations = DraftStore.merging(firstPage(list), account: account)
      error = nil
      hasLoadedConversations = true
      if let result = try await fetchedContexts {
        guard self.client === client, current == client.generation, loadRevision == revision else {
          return
        }
        contexts = result.contexts
        contextsLoaded = true
      }
      error = nil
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

  var canNotify: Bool {
    guard let client, let identity, !confirmingAccount else { return false }
    return identity.permissions?.contains("push") == true
      && AIConsent.saved(in: defaults)[client.baseURL, identity.recipients]
  }

  func offerNotifications() {
    guard canNotify, let client, let identity else { return }
    let account = client.baseURL.absoluteString + identity.user
    guard pushAccount != account else { return }
    pushAccount = account
    Task { await requestPushNotifications() }
  }

  func visibleConversations(webOnly: Bool) -> [Conversation] {
    sidebarConversations(conversations).filter {
      filter.includes($0) && (!webOnly || $0.surface == "web")
    }
  }

  private var listQuery: [URLQueryItem] {
    filter.query
      + (webOnly ? [URLQueryItem(name: "surface", value: "web")] : [])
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
    guard paged, list.nextCursor != nil, let floor = list.sessions.last?.lastActivityAt else {
      paged = false
      nextCursor = list.nextCursor
      return list.sessions
    }
    let servedIDs = Set(list.sessions.map(\.id))
    return list.sessions
      + conversations.filter { row in
        !servedIDs.contains(row.id) && row.localOnly != true && filter.includes(row)
          && (filter == .archived || row.pinned != true) && (row.lastActivityAt ?? 0) <= floor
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

  func select(_ filter: ConversationFilter) async {
    guard filter != self.filter else { return }
    self.filter = filter
    resetPaging()
    nextCursor = nil
    conversations = []
    hasLoadedConversations = false
    error = nil
    await load(refreshIdentity: false)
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

  private func mutate(
    _ conversation: Conversation,
    _ operation: (APIClient) async throws -> (inout Conversation) -> Void
  ) async {
    guard let client, conversation.localOnly != true,
      updatingConversationIDs.insert(conversation.id).inserted
    else { return }
    let generation = client.generation
    defer {
      if self.client === client, client.generation == generation {
        updatingConversationIDs.remove(conversation.id)
      }
    }
    do {
      let apply = try await operation(client)
      guard self.client === client, client.generation == generation else { return }
      if let index = conversations.firstIndex(where: { $0.id == conversation.id }) {
        apply(&conversations[index])
      }
      await load()
    } catch QMError.signedOut {
      if self.client === client { resetAfterSessionLoss() }
    } catch is CancellationError {
    } catch {
      guard self.client === client, client.generation == generation else { return }
      self.error = error.localizedDescription
    }
  }

  func update(_ conversation: Conversation, patch: [String: Any]) async {
    await mutate(conversation) { client in
      let updated: ConversationUpdate = try await client.fetch(
        "api/sessions/\(conversation.id)", body: patch)
      let resolved = updated.session
      return { row in
        guard resolved.id == row.id else { return }
        row.title = resolved.title
        row.pinned = resolved.pinned
        row.archived = resolved.archived
        row.color = resolved.color
        row.unread = resolved.unread
        row.mentions = resolved.mentions
      }
    }
  }

  func open(_ conversation: Conversation?) {
    openThread = conversation?.threadRef
  }

  func markRead(_ conversation: Conversation) async {
    guard let client, conversation.tracksUnread else { return }
    if let index = conversations.firstIndex(where: { $0.id == conversation.id }) {
      conversations[index].unread = false
      conversations[index].mentions = nil
    }
    do {
      let _: ConversationUpdate = try await client.fetch(
        "api/sessions/\(conversation.id)", body: ["unread": false])
    } catch { Log.background.failure("Marking a conversation read", error) }
  }

  func newConversation() -> Conversation? {
    identity.map { .draft(user: $0.user, scopeId: $0.personalScope) }
  }

  func signOut() {
    signIn.cancel()
    if let client { forget(client, user: identity?.user) }
    resetAfterSessionLoss()
    if exploringDemo { client = savedWorkspace() }
    error = nil
  }

  func signOut(_ account: SavedAccount) {
    guard account.id != client?.vault.account else { return signOut() }
    forget(savedClient(account), user: account.user)
  }

  private func forget(_ client: APIClient, user: String?) {
    let id = client.vault.account
    let user = user ?? accounts.first { $0.id == id }?.user
    let others = accounts.filter { $0.id != id }
    if !others.contains(where: { $0.origin == client.baseURL && $0.user == user }) {
      if client.hasSession, let pushToken {
        client.sendDetached(
          "api/push/device", query: [.init(name: "token", value: pushToken)], method: "DELETE")
      }
      if let user { DraftStore.removeAccount(client.baseURL.absoluteString + user) }
    }
    client.signOut()
    saveAccounts(others)
    if let current = self.client, !current.hasSession,
      current.vault.account != current.baseURL.absoluteString,
      !others.contains(where: { $0.origin == current.baseURL })
    {
      open(current.baseURL)
    }
  }

  func resetAfterSessionLoss() {
    guard client?.hasSession != true else { return }
    clearAccount()
    if client?.sessionExpired == true { error = QMError.signedOut.localizedDescription }
  }

  private func clearAccount() {
    VoiceShortcutSession.shared.end()
    loadRevision = UUID()
    resetPaging()
    loading = false
    cleanedAccount = nil
    pushAccount = nil
    identity = nil
    confirmingAccount = false
    accountBeforeAdding = nil
    conversations = []
    filter = .active
    nextCursor = nil
    openThread = nil
    contexts = []
    contextsLoaded = false
    hasLoadedConversations = false
    updatingConversationIDs = []
  }
}
