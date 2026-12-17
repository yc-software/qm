import SwiftUI

struct NativeConnector: Decodable {
  struct Host: Decodable { let host: String? }
  let mcpLabel: String?
  let hosts: [Host]?
  let connected: Bool?
  let needsReconnect: Bool?
  let available: Bool?
  let refreshError: String?
}
struct NativeConnectors: Decodable { let providers: [String: NativeConnector] }
struct NativeCredential: Decodable, Identifiable {
  struct Field: Decodable { let envKey: String }
  let id: String
  let service: String
  let kind: String?
  let envKey: String?
  let fields: [Field]?
  let targets: [String]?
  let accountLabel: String?
  let credentialHandle: String?
  let createdAt: Double?
  let expiresAt: Double?
  var keys: [String] { fields?.map(\.envKey) ?? envKey.map { [$0] } ?? [] }
}
struct NativeCredentialGrant: Decodable, Identifiable {
  let id: String
  let credentialId: String
  let audienceScopeId: String
  let mode: String
  let purpose: String
  let status: String
  let expiresAt: Double?
}
struct NativeCredentialAsk: Decodable, Identifiable {
  let id: String
  let credentialId: String
  let requesterId: String
  let requesterScopeId: String?
  let requestedMode: String?
  let purpose: String
  let expiresAt: Double
}
private struct NativeAskDecision: Decodable {
  struct Ask: Decodable { let status: String }
  let ask: Ask
}
extension APIClient {
  func decideCredentialAsk(_ id: String, decision: String) async throws -> String {
    let result: NativeAskDecision = try await fetch(
      "api/keychain/approvals/\(id.apiComponent)", body: ["decision": decision])
    return result.ask.status
  }
}
struct NativeConnectorCredential: Decodable {
  let credentialId: String
  let host: String
  let accountType: String?
}
struct NativeKeychainOverview: Decodable {
  let connectorCredentials: [NativeConnectorCredential]?
  let credentials: [NativeCredential]?
  let grants: [NativeCredentialGrant]?
  let asks: [NativeCredentialAsk]?
  let scopeNames: [String: String]?
}

struct NativeKeychainItem: Identifiable {
  enum State: Int, Comparable {
    case reconnect, expired, connected, stored, available
    static func < (lhs: State, rhs: State) -> Bool { lhs.rawValue < rhs.rawValue }
  }
  struct Access: Identifiable {
    let id: String
    let audience: String
    let purpose: String
    let once: Bool
    let expiresAt: Double?
    let via: String?
    let granted: Bool
    var terms: String {
      [
        once ? "One-time" : "", via ?? "",
        expiresAt.map {
          "\(granted ? "Expires" : "Request expires") \(NativeKeychainItem.date($0))"
        } ?? "",
      ].filter { !$0.isEmpty }.joined(separator: " · ")
    }
  }
  static let connectors: [String: (name: String, hosts: String)] = [
    "google": ("Google Workspace", "Gmail, Calendar, Drive, Sheets"),
    "slack": ("Slack", "Channels & messages"), "notion": ("Notion", "Pages & databases"),
    "linear": ("Linear", "Issues & projects"), "github": ("GitHub", "Repos, issues & PRs"),
    "dropbox": ("Dropbox", "Files & folders"), "x": ("X (Twitter)", "Posts & profile"),
    "zoom": ("Zoom", "Meetings"),
  ]
  let id: String
  let account: Bool
  let name: String
  let detail: String
  let code: String
  let state: State
  let connectable: Bool
  let access: [Access]
  let requests: [Access]
  var credential: NativeCredential? = nil
  var refreshError: String? = nil

  var hasPage: Bool { state != .available || !access.isEmpty || !requests.isEmpty }
  var subtitle: String { [detail, code].filter { !$0.isEmpty }.joined(separator: " · ") }
  var warning: String? {
    if state == .reconnect { return "Reconnect needed" }
    if state == .expired, let expiry = credential?.expiresAt {
      return "Expired \(Self.date(expiry))"
    }
    return nil
  }
  var status: String {
    [
      warning ?? "",
      requests.isEmpty ? "" : requests.count == 1 ? "1 request" : "\(requests.count) requests",
      state == .connected ? "Connected" : "",
    ].filter { !$0.isEmpty }.joined(separator: " · ")
  }
  func audiences(_ query: String) -> [String] {
    var names: [String] = []
    for entry in access where !names.contains(entry.audience) { names.append(entry.audience) }
    let hit = names.filter { !query.isEmpty && $0.lowercased().contains(query) }
    return hit + names.filter { !hit.contains($0) }
  }
  func matches(_ query: String) -> Bool {
    query.isEmpty
      || ([name, detail, code] + (access + requests).map(\.audience)).contains {
        $0.lowercased().contains(query)
      }
  }

  static func date(_ ms: Double) -> String {
    Date(timeIntervalSince1970: ms / 1000).formatted(date: .abbreviated, time: .omitted)
  }
  static func connectorName(_ id: String, _ provider: NativeConnector?) -> String {
    connectors[id]?.name ?? provider?.mcpLabel ?? id
  }
  static func isExpired(_ credential: NativeCredential, at: Double) -> Bool {
    credential.kind != "file" && credential.kind != "connector"
      && credential.expiresAt.map { $0 < at } == true
  }
  static func isActiveGrant(_ grant: NativeCredentialGrant, live: Bool, at: Double) -> Bool {
    live && grant.status == "active" && grant.expiresAt.map { $0 > at } != false
  }
  static func scopeLabel(_ scope: String, names: [String: String]) -> String {
    if let name = names[scope], !name.isEmpty { return name }
    let parts = scope.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
    let ref = parts.count > 1 ? String(parts[1]) : ""
    switch parts.first.map(String.init) {
    case "personal": return ref.isEmpty ? "a personal DM" : ref
    case "channel": return ref.isEmpty ? "a Slack channel" : "a Slack channel (\(ref))"
    case "group": return "a group DM"
    case "team": return ref.isEmpty ? "a team" : "a team (\(ref))"
    case "org": return "the whole org"
    default: return scope
    }
  }
  static func items(
    providers: [String: NativeConnector], overview: NativeKeychainOverview,
    at: Double = Date().timeIntervalSince1970 * 1000
  ) -> [NativeKeychainItem] {
    let names = overview.scopeNames ?? [:]
    func access(_ ids: [String: String], live: Bool) -> [Access] {
      (overview.grants ?? []).filter {
        ids[$0.credentialId] != nil && isActiveGrant($0, live: live, at: at)
      }.map {
        Access(
          id: $0.id, audience: scopeLabel($0.audienceScopeId, names: names), purpose: $0.purpose,
          once: $0.mode == "once", expiresAt: $0.expiresAt,
          via: ids[$0.credentialId].flatMap { $0.isEmpty ? nil : $0 }, granted: true)
      }.sorted { $0.audience.localizedCompare($1.audience) == .orderedAscending }
    }
    func requests(_ ids: [String: String]) -> [Access] {
      (overview.asks ?? []).filter { ids[$0.credentialId] != nil }.map {
        Access(
          id: $0.id,
          audience: $0.requesterScopeId.map { scopeLabel($0, names: names) } ?? $0.requesterId,
          purpose: $0.purpose, once: $0.requestedMode == "once", expiresAt: $0.expiresAt, via: nil,
          granted: false)
      }
    }
    let accounts = providers.map { id, provider in
      let hosts = (provider.hosts ?? []).compactMap(\.host)
      let linked = (overview.connectorCredentials ?? []).filter { hosts.contains($0.host) }
      let several = Set(linked.map(\.host)).count > 1
      let ids = Dictionary(
        linked.map {
          (
            $0.credentialId,
            [several ? $0.host : "", $0.accountType == "default" ? "" : $0.accountType ?? ""]
              .filter { !$0.isEmpty }.joined(separator: " · ")
          )
        }, uniquingKeysWith: { first, _ in first })
      return NativeKeychainItem(
        id: id, account: true, name: connectorName(id, provider),
        detail: connectors[id]?.hosts ?? hosts.joined(separator: ", "), code: "",
        state: provider.needsReconnect == true
          ? .reconnect : provider.connected == true ? .connected : .available,
        connectable: provider.available == true, access: access(ids, live: true),
        requests: requests(ids), refreshError: provider.refreshError)
    }
    let credentials = (overview.credentials ?? []).map { credential in
      let expired = isExpired(credential, at: at)
      let shown = credential.keys.isEmpty ? credential.targets ?? [] : credential.keys
      return NativeKeychainItem(
        id: credential.id, account: false, name: credential.service,
        detail: credential.accountLabel ?? "",
        code: shown.first.map { shown.count > 1 ? "\($0) +\(shown.count - 1)" : $0 } ?? "",
        state: expired ? .expired : .stored, connectable: false,
        access: access([credential.id: ""], live: !expired),
        requests: requests([credential.id: ""]),
        credential: credential)
    }
    return (accounts + credentials).sorted {
      if $0.state != $1.state { return $0.state < $1.state }
      if $0.requests.isEmpty != $1.requests.isEmpty { return !$0.requests.isEmpty }
      return $0.name.localizedCompare($1.name) == .orderedAscending
    }
  }
}

@MainActor @Observable
final class KeychainModel {
  let client: APIClient
  var providers: [String: NativeConnector] = [:]
  var overview: NativeKeychainOverview?
  var error: String?
  var busy = false
  private let loader = LoadGuard()
  var loading: Bool { loader.loading }
  private let authorization = ConnectionAuthorization()
  private var authorizationRevision = UUID()
  init(client: APIClient) { self.client = client }
  var items: [NativeKeychainItem] {
    overview.map { NativeKeychainItem.items(providers: providers, overview: $0) } ?? []
  }
  func load(afterMutation: Bool = false) async {
    guard !busy || afterMutation else { return }
    await loader.run {
      async let connectors: NativeConnectors = try await client.fetch("api/connectors")
      async let keys: NativeKeychainOverview = try await client.fetch("api/keychain/overview")
      return try await (connectors, keys)
    } apply: { connectors, keys in
      providers = connectors.providers.filter {
        $0.value.available == true || $0.value.connected == true || $0.value.needsReconnect == true
      }
      overview = keys
      error = nil
    } failed: {
      error = $0.localizedDescription
    }
  }
  func connect(_ provider: String) async {
    guard !busy else { return }
    let attempt = UUID()
    authorizationRevision = attempt
    busy = true
    error = nil
    loader.cancel()
    defer { busy = false }
    do {
      struct Start: Decodable { let authorizeUrl: String }
      let state = UUID().uuidString
      let start: Start = try await client.fetch(
        "api/connectors/\(provider.apiComponent)/start",
        body: ["state": state, "returnTo": "/keychain", "mobileReturn": true])
      guard authorizationRevision == attempt, !Task.isCancelled else { throw CancellationError() }
      let request = try ConnectionRequest(
        body: ["authorizeUrl": start.authorizeUrl, "state": state, "returnTo": "/keychain"],
        base: client.baseURL)
      let outcome = try await authorization.authorize(request, client: client)
      let refusal = ConnectionAuthorization.refusal(in: outcome)
      guard refusal == nil,
        URLComponents(string: outcome)?.queryItems?.first(where: { $0.name == "status" })?.value
          != "error"
      else {
        throw QMError.message(
          "The provider did not complete authorization\(refusal.map { " (\($0))" } ?? ""). Try connecting again."
        )
      }
      await load(afterMutation: true)
    } catch is CancellationError {
      if authorizationRevision == attempt { await load(afterMutation: true) }
    } catch {
      if authorizationRevision == attempt && !Task.isCancelled {
        self.error = error.localizedDescription
      }
    }
  }
  func cancel() {
    authorizationRevision = UUID()
    authorization.cancel()
  }
  func mutate(_ path: String, body: [String: Any] = [:], method: String = "POST") async {
    guard !busy else { return }
    busy = true
    error = nil
    loader.cancel()
    defer { busy = false }
    do {
      let _: MutationReceipt = try await client.fetch(path, body: body, method: method)
      await load(afterMutation: true)
    } catch { self.error = error.localizedDescription }
  }
}

struct NativeKeychainRow: View {
  let item: NativeKeychainItem
  var query = ""
  var body: some View {
    HStack(alignment: .top, spacing: 12) {
      if item.account {
        NativeServiceLogo(service: item.id)
      } else {
        Image(systemName: item.credential?.kind == "file" ? "doc" : "key").frame(width: 28)
      }
      VStack(alignment: .leading, spacing: 4) {
        Text(item.name).font(.headline)
        if !item.subtitle.isEmpty {
          Text(item.subtitle).font(.caption).foregroundStyle(.secondary)
        }
        let audiences = item.audiences(query)
        if !audiences.isEmpty {
          Label(
            audiences.prefix(2).joined(separator: " · ")
              + (audiences.count > 2 ? " +\(audiences.count - 2)" : ""),
            systemImage: "person.2"
          ).font(.caption).foregroundStyle(.secondary)
        }
        if !item.status.isEmpty {
          Text(item.status).font(.caption)
            .foregroundStyle(
              item.warning == nil ? AnyShapeStyle(.secondary) : AnyShapeStyle(QMTheme.warning))
        }
      }
    }
    .padding(.vertical, 4)
  }
}

struct NativeKeychainView: View {
  @State private var model: KeychainModel
  @State private var adding = false
  @State private var query = ""
  init(client: APIClient) { _model = State(initialValue: KeychainModel(client: client)) }
  private func rows(account: Bool) -> [NativeKeychainItem] {
    let search = query.trimmingCharacters(in: .whitespaces).lowercased()
    return model.items.filter { $0.account == account && $0.matches(search) }
  }
  @ViewBuilder private func row(_ item: NativeKeychainItem) -> some View {
    let search = query.trimmingCharacters(in: .whitespaces).lowercased()
    if item.hasPage {
      NavigationLink {
        NativeKeychainItemDetail(model: model, id: item.id)
      } label: {
        NativeKeychainRow(item: item, query: search)
      }
    } else if item.connectable {
      NativeConnectionRow(service: item.id, name: item.name, detail: item.detail) {
        Button("Connect") { Task { await model.connect(item.id) } }.primaryConnectionAction()
      }
    } else {
      NativeKeychainRow(item: item, query: search)
    }
  }
  var body: some View {
    QMList {
      if model.busy {
        NativeActionLabel(
          title: "Update keychain", busyTitle: "Updating keychain…", busy: model.busy)
      }
      if let error = model.error { Text(error).foregroundStyle(.red) }
      if model.loading && model.overview == nil && model.error == nil {
        NativeCollectionLoading(label: "Loading keychain", symbol: "key")
      }
      Section("Accounts") {
        NavigationLink("Browse app connections") { NativeConnectedApps(client: model.client) }
        ForEach(rows(account: true)) { row($0) }
        if model.providers.isEmpty && model.overview != nil && model.error == nil {
          Text("No providers are configured for this workspace.").foregroundStyle(.secondary)
        }
      }
      Section("Credentials") {
        ForEach(rows(account: false)) { row($0) }
        Button("Add credential", systemImage: "key.badge.ellipsis") { adding = true }
      }
    }
    .disabled(model.busy).navigationTitle("Keychain")
    .searchable(text: $query, prompt: "Search keychain")
    .scrollContentBackground(.hidden).background(QMTheme.paper)
    .modifier(
      NativeCollectionRefresh(
        active: model.loading && (model.overview != nil || model.error != nil) && !model.busy,
        label: "Refreshing keychain")
    )
    .task { await model.load() }.refreshable { await model.load() }
    .onDisappear { model.cancel() }
    .sheet(
      isPresented: $adding, onDismiss: { Task { await model.load() } },
      content: { NativeCredentialCreation(client: model.client) })
  }
}

struct NativeKeychainItemDetail: View {
  @Bindable var model: KeychainModel
  let id: String
  @Environment(\.dismiss) private var dismiss
  @State private var removing = false
  @State private var revoke: NativeKeychainItem.Access?
  var body: some View {
    if let item = model.items.first(where: { $0.id == id }) {
      detail(item)
    } else {
      ContentUnavailableView("Not in your keychain", systemImage: "key")
    }
  }
  private func entry(_ entry: NativeKeychainItem.Access) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(entry.audience).font(.headline)
      Text(entry.purpose)
      if !entry.terms.isEmpty {
        Text(entry.terms).font(.caption).foregroundStyle(.secondary)
      }
      if entry.granted { Button("Revoke", role: .destructive) { revoke = entry } }
    }
  }
  private func detail(_ item: NativeKeychainItem) -> some View {
    let grants = "\(item.access.count) active grant\(item.access.count == 1 ? "" : "s")"
    return QMList {
      if model.busy {
        NativeActionLabel(title: "Update keychain", busyTitle: "Updating keychain…", busy: true)
      }
      Section {
        NativeKeychainRow(item: item)
        if item.state == .reconnect, let failure = item.refreshError {
          Label("Refresh failed: \(failure)", systemImage: "exclamationmark.triangle")
            .foregroundStyle(QMTheme.warning)
        }
        if item.connectable {
          Button(item.state == .available ? "Connect" : "Reconnect") {
            Task { await model.connect(item.id) }
          }
        }
      }
      if !item.requests.isEmpty {
        Section("Awaiting approval") { ForEach(item.requests) { entry($0) } }
      }
      Section("Access") {
        if item.access.isEmpty { Text("No access granted.").foregroundStyle(.secondary) }
        ForEach(item.access) { entry($0) }
      }
      if let credential = item.credential { facts(credential) }
      if let error = model.error { Text(error).foregroundStyle(.red) }
      if item.state != .available {
        Button(item.account ? "Disconnect" : "Delete", role: .destructive) { removing = true }
      }
    }
    .disabled(model.busy).navigationTitle(item.name)
    .scrollContentBackground(.hidden).background(QMTheme.paper)
    .confirmationDialog(
      item.account ? "Disconnect \(item.name)?" : "Delete \(item.name)?", isPresented: $removing
    ) {
      Button(item.account ? "Disconnect account" : "Delete credential", role: .destructive) {
        Task {
          if item.account {
            await model.mutate("api/connectors/revoke", body: ["provider": item.id])
          } else {
            await model.mutate(
              "api/keychain/credentials/\(item.id.apiComponent)", method: "DELETE")
          }
          if model.error == nil { dismiss() }
        }
      }
    } message: {
      Text(
        item.account
          ? "\(item.access.isEmpty ? "" : "It will also stop \(grants) for this account. ")Automations using this account may stop working."
          : "\(item.access.isEmpty ? "" : "It will immediately revoke \(grants). ")Automations using it may stop working. The credential cannot be recovered."
      )
    }
    .confirmationDialog(
      "Revoke this grant?",
      isPresented: Binding(get: { revoke != nil }, set: { if !$0 { revoke = nil } })
    ) {
      if let revoke {
        Button("Revoke", role: .destructive) {
          Task { await model.mutate("api/keychain/grants/\(revoke.id.apiComponent)/revoke") }
        }
      }
    }
  }
  @ViewBuilder private func facts(_ credential: NativeCredential) -> some View {
    Section("Details") {
      if let handle = credential.credentialHandle {
        LabeledContent("Handle") { Text(handle).monospaced().textSelection(.enabled) }
        Button("Copy handle", systemImage: "doc.on.doc") { UIPasteboard.general.string = handle }
      }
      if !credential.keys.isEmpty {
        LabeledContent(credential.keys.count > 1 ? "Variables" : "Variable") {
          Text(credential.keys.joined(separator: ", ")).monospaced()
        }
      }
      if let targets = credential.targets, !targets.isEmpty {
        LabeledContent("Files") { Text(targets.joined(separator: ", ")).monospaced() }
      }
      if let added = credential.createdAt {
        LabeledContent("Added", value: NativeKeychainItem.date(added))
      }
      if let expiry = credential.expiresAt {
        LabeledContent("Expires", value: NativeKeychainItem.date(expiry))
      }
    }
  }
}

struct NativeCredentialCreation: View {
  let client: APIClient
  @Environment(\.dismiss) private var dismiss
  @State private var service = ""
  @State private var envKey = ""
  @State private var purpose = ""
  @State private var secret = ""
  @State private var busy = false
  @State private var error: String?
  var body: some View {
    NavigationStack {
      QMForm {
        Section("Credential") {
          TextField("Service", text: $service)
          TextField("Environment key (optional)", text: $envKey).textInputAutocapitalization(
            .characters
          ).autocorrectionDisabled()
          TextField("Purpose", text: $purpose, axis: .vertical)
          SecureField("Secret", text: $secret).textInputAutocapitalization(.never)
            .autocorrectionDisabled()
        }
        Text("Stored in your workspace keychain. The secret is not saved on this device.").font(
          .caption)
        if let error { Text(error).foregroundStyle(.red) }
      }
      .disabled(busy).navigationTitle("Add credential")
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }.disabled(busy)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button {
            Task { await save() }
          } label: {
            NativeActionLabel(title: "Save", busyTitle: "Saving…", busy: busy, compact: true)
          }.disabled(
            busy
              || [service, purpose, secret].contains {
                $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
              })
        }
      }.interactiveDismissDisabled(busy)
    }
  }
  static func redemption(_ raw: String, base: URL) throws -> (path: String, query: [URLQueryItem]) {
    guard let url = URL(string: raw, relativeTo: base)?.absoluteURL,
      APIClient.sameOrigin(url, base), url.user == nil, url.password == nil,
      url.fragment == nil,
      url.path.range(of: "^/drop/[a-zA-Z0-9_-]+/form$", options: .regularExpression) != nil,
      let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
      items.count == 1, items[0].name == "t", items[0].value?.isEmpty == false
    else { throw QMError.message("Could not verify the credential save destination.") }
    return (String(url.path.dropFirst().dropLast(5)), items)
  }
  private func save() async {
    guard !busy else { return }
    busy = true
    error = nil
    defer { busy = false }
    do {
      struct Drop: Decodable { let url: String }
      let result: Drop = try await client.fetch(
        "api/keychain/drops",
        body: [
          "service": service.trimmingCharacters(in: .whitespacesAndNewlines),
          "envKey": envKey.trimmingCharacters(in: .whitespacesAndNewlines),
          "purpose": purpose.trimmingCharacters(in: .whitespacesAndNewlines),
        ])
      let target = try Self.redemption(result.url, base: client.baseURL)
      let _: MutationReceipt = try await client.fetch(
        target.path, body: ["secret": secret], query: target.query)
      secret = ""
      dismiss()
    } catch { self.error = error.localizedDescription }
  }
}
