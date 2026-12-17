import SwiftUI

struct NativeAppGrant: Decodable, Identifiable {
  let scope: String
  let permission: String
  var id: String { scope }
}

struct NativeShareCandidate: Identifiable, Equatable {
  let scopeId: String
  let name: String
  let detail: String
  var email: String? = nil
  var id: String { scopeId }
}

struct NativeShareState: Decodable {
  struct Offers: Decodable {
    let org: Bool
    let manage: Bool
    let email: Bool
    let isPublic: Bool
    enum CodingKeys: String, CodingKey {
      case org, manage, email
      case isPublic
    }
  }
  struct Invitation: Decodable { let emailProblem: String? }
  let owner: String?
  let isPublic: Bool?
  let externalSharing: Bool?
  let offers: Offers?
  let grantees: [NativeAppGrant]
  let labels: [String: String]?
  let names: [String: String]?
  let invitation: Invitation?
  enum CodingKeys: String, CodingKey {
    case owner, offers, grantees, labels, names, invitation, externalSharing
    case isPublic
  }
}

enum NativeGeneralAccess: CaseIterable {
  case restricted, org
  case isPublic
}

@MainActor @Observable
final class AppPermissionsModel {
  struct Team: Decodable {
    let scopeId: String
    let name: String
    let memberCount: Int
  }
  let client: APIClient
  let app: NativeApp
  var orgName = "Your organization"
  var owner: String?
  var grants: [NativeAppGrant] = []
  var isPublic = false
  var externalSharing = true
  var offers = NativeShareState.Offers(org: true, manage: true, email: true, isPublic: true)
  var savingScope: String?
  var savingPublic = false
  var loaded = false
  var loading = true
  var error: String?
  private var labels: [String: String] = [:]
  private var teams: [Team] = []
  private var contexts: [WorkspaceContext] = []
  var busy: Bool { savingScope != nil || savingPublic }
  private var saves = 0
  private var endpoint: String { "api/shares/deploy/\(app.id.apiComponent)" }
  init(client: APIClient, app: NativeApp) {
    self.client = client
    self.app = app
  }
  static func isOrg(_ scope: String) -> Bool { ScopeKind(scopeId: scope) == .org }
  var orgOwned: Bool { owner.map(Self.isOrg) == true }
  var orgGrant: NativeAppGrant? { grants.first { Self.isOrg($0.scope) } }
  var general: NativeGeneralAccess {
    isPublic ? .isPublic : orgOwned || orgGrant != nil ? .org : .restricted
  }
  var generalChoices: [NativeGeneralAccess] {
    offers.isPublic || isPublic ? NativeGeneralAccess.allCases : [.restricted, .org]
  }
  var generalNote: String {
    switch general {
    case .isPublic: "Anyone on the internet with the link can open. No sign-in required"
    case .org: "Anyone signed in to \(orgName) can open"
    case .restricted: "Only people with access can open"
    }
  }
  var listedGrants: [NativeAppGrant] {
    grants.filter { !offers.org || general != .org || !Self.isOrg($0.scope) }
  }
  func label(_ scope: String) -> String {
    if Self.isOrg(scope) { return orgName }
    if let label = labels[scope], !label.isEmpty { return label }
    let ref = ScopeKind.ref(scope)
    switch ScopeKind(scopeId: scope) {
    case .personal: return ref
    case .team: return "Team \(ref)"
    case .persona: return "Bot"
    default: return contexts.first { $0.scopeId == scope }?.title ?? scope
    }
  }
  func candidates(people: [DirectoryPerson], query: String) -> [NativeShareCandidate] {
    let term = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !term.isEmpty else { return [] }
    let found =
      teams.filter { $0.name.lowercased().contains(term) }.map {
        NativeShareCandidate(
          scopeId: $0.scopeId, name: $0.name,
          detail: $0.memberCount == 1 ? "Team · 1 member" : "Team · \($0.memberCount) members")
      }
      + people.map { .init(scopeId: $0.scopeId, name: $0.displayName, detail: $0.principalId) }
      + contexts.filter { !$0.isPersonal && $0.name?.lowercased().contains(term) == true }.map {
        .init(scopeId: $0.scopeId, name: $0.title, detail: "Context")
      }
    return found.filter { candidate in
      candidate.scopeId != owner && !grants.contains { $0.scope == candidate.scopeId }
    }
  }
  func emailInvite(_ query: String, people: [DirectoryPerson]) -> NativeShareCandidate? {
    let email = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let parts = email.split(separator: "@", omittingEmptySubsequences: false)
    guard externalSharing, offers.email, email.count <= 254, parts.count == 2,
      !parts[0].isEmpty, parts[1].split(separator: ".").count > 1,
      !parts[1].hasPrefix("."), !parts[1].hasSuffix("."),
      !email.contains(where: { $0.isWhitespace || ",;<>\"".contains($0) })
    else { return nil }
    let taken = ([owner].compactMap { $0 } + grants.map(\.scope)).map {
      ScopeKind.ref($0).lowercased()
    }
    guard !taken.contains(email), !people.contains(where: { $0.principalId.lowercased() == email })
    else { return nil }
    return .init(scopeId: email, name: email, detail: "Invite by email", email: email)
  }
  func load() async {
    loading = true
    defer { loading = false }
    let started = saves
    do {
      let result: NativeShareState = try await client.fetch(endpoint)
      try Task.checkCancellation()
      guard started == saves else { return }
      apply(result)
      loaded = true
    } catch {
      if !Task.isCancelled, started == saves { self.error = error.localizedDescription }
    }
    await loadPlaces()
  }
  private func loadPlaces() async {
    struct Teams: Decodable { let teams: [Team]? }
    do {
      async let teams: Teams = client.fetch(
        "api/directory/teams", query: [.init(name: "member", value: "1")])
      async let contexts: WorkspaceContexts = client.fetch("api/contexts")
      (self.teams, self.contexts) = (try await teams.teams ?? [], try await contexts.contexts)
    } catch {
      if !Task.isCancelled { Log.background.failure("Loading share places", error) }
    }
  }
  @discardableResult
  func change(_ candidate: NativeShareCandidate, access: String) async -> Bool {
    await save(
      candidate.scopeId,
      body: candidate.email.map { ["email": $0, "access": "view"] }
        ?? ["scope": candidate.scopeId, "access": access])
  }
  @discardableResult
  func change(_ scope: String, access: String) async -> Bool {
    await save(scope, body: ["scope": scope, "access": access])
  }
  private func save(_ scope: String, body: [String: Any]) async -> Bool {
    guard !busy else { return false }
    saves += 1
    savingScope = scope
    defer { savingScope = nil }
    do {
      let result: NativeShareState = try await client.fetch(endpoint, body: body)
      apply(result)
      if let problem = result.invitation?.emailProblem {
        error = "Access granted, but no invitation email was sent: \(problem)"
      }
      return true
    } catch {
      self.error = error.localizedDescription
      return false
    }
  }
  func setGeneral(_ next: NativeGeneralAccess) async {
    guard !busy, !orgOwned, next != general, offers.isPublic || !isPublic,
      next != .isPublic || externalSharing
    else { return }
    saves += 1
    savingPublic = true
    defer { savingPublic = false }
    do {
      if next == .isPublic {
        apply(try await client.fetch(endpoint, body: ["public": true]))
        return
      }
      if isPublic { apply(try await client.fetch(endpoint, body: ["public": false])) }
      if next == .org && orgGrant == nil {
        apply(try await client.fetch(endpoint, body: ["scope": "org", "access": "view"]))
      }
      if next == .restricted, let grant = orgGrant {
        apply(try await client.fetch(endpoint, body: ["scope": grant.scope, "access": "none"]))
      }
    } catch {
      self.error = error.localizedDescription
    }
  }
  private func apply(_ result: NativeShareState) {
    owner = result.owner ?? owner
    grants = result.grantees
    isPublic = result.isPublic == true
    if let externalSharing = result.externalSharing { self.externalSharing = externalSharing }
    if let offers = result.offers { self.offers = offers }
    labels.merge(result.labels ?? [:]) { $1 }
    labels.merge(result.names ?? [:]) { $1 }
    error = nil
  }
}

struct NativeAppPermissions: View {
  @State private var model: AppPermissionsModel
  @State private var search: NativePeopleSearchModel
  @State private var selected: NativeShareCandidate?
  @State private var access = "view"
  @State private var searchAttempt = 0
  @Environment(\.qmIdentity) private var identity
  private var searchTerm: String { search.query.trimmingCharacters(in: .whitespacesAndNewlines) }
  private var matches: [NativeShareCandidate] {
    model.candidates(people: search.matches, query: search.query)
      + [model.emailInvite(search.query, people: search.matches)].compactMap { $0 }
  }
  init(client: APIClient, app: NativeApp) {
    _model = State(initialValue: AppPermissionsModel(client: client, app: app))
    _search = State(initialValue: NativePeopleSearchModel(client: client))
  }
  private func accessMenu(_ grant: NativeAppGrant) -> some View {
    Menu(grant.permission == "write" ? "Can manage" : "Can view") {
      Button("Can view") { Task { await model.change(grant.scope, access: "view") } }
      if model.offers.manage {
        Button("Can manage") { Task { await model.change(grant.scope, access: "manage") } }
      }
      if !AppPermissionsModel.isOrg(grant.scope) {
        Button("Remove access", role: .destructive) {
          Task { await model.change(grant.scope, access: "none") }
        }
      }
    }
  }
  var body: some View {
    QMList {
      if let error = model.error { Text(error).foregroundStyle(.red) }
      Section("Add people") {
        if let selected {
          LabeledContent(selected.name, value: selected.detail)
          if selected.email == nil {
            Picker("Access", selection: $access) {
              Text("Can view").tag("view")
              if model.offers.manage { Text("Can manage").tag("manage") }
            }
          } else {
            LabeledContent("Access", value: "Can view")
            Text(
              "They receive an app link by email and sign in with this address. This does not add them to your organization."
            ).font(.caption).foregroundStyle(.secondary)
          }
          Button {
            Task {
              if await model.change(selected, access: access) {
                self.selected = nil
                search.query = ""
              }
            }
          } label: {
            NativeActionLabel(
              title: "Add", busyTitle: "Saving…", busy: model.savingScope == selected.scopeId)
          }.disabled(!model.loaded)
          Button("Cancel", role: .cancel) { self.selected = nil }
        } else {
          TextField(
            model.offers.email
              ? "Add people, teams, or channels by name or email"
              : "Add people, teams, or channels by name", text: $search.query
          ).textInputAutocapitalization(.never).autocorrectionDisabled()
          ForEach(matches) { candidate in
            Button {
              selected = candidate
              access = "view"
            } label: {
              VStack(alignment: .leading) {
                Text(candidate.email.map { "Add \($0) with view access" } ?? candidate.name)
                Text(candidate.detail).font(.caption).foregroundStyle(.secondary)
              }
            }
          }
          if search.searching {
            NativePeopleSearchLoading(label: "Searching people for \"\(searchTerm)\"…")
          } else if let searchError = search.error {
            Text(searchError).foregroundStyle(.red)
            Button("Try search again") { searchAttempt += 1 }
          } else if search.completed && matches.isEmpty {
            Text("No additional people found.").foregroundStyle(.secondary)
          }
        }
      }
      Section("People with access") {
        if model.loading && !model.loaded {
          NativePeopleSearchLoading(label: "Loading access…")
        }
        if let owner = model.owner {
          LabeledContent(model.label(owner), value: "Owner")
        }
        ForEach(model.listedGrants) { grant in
          HStack {
            Text(model.label(grant.scope))
            Spacer()
            if model.savingScope == grant.scope {
              NativeActionLabel(title: "Access", busyTitle: "Saving…", busy: true)
            } else {
              accessMenu(grant)
            }
          }
        }
      }
      if model.offers.org {
        Section("General access") {
          Picker(
            "General access",
            selection: Binding(
              get: { model.general }, set: { value in Task { await model.setGeneral(value) } })
          ) {
            ForEach(model.generalChoices, id: \.self) { choice in
              switch choice {
              case .restricted: Text("Restricted").tag(choice)
              case .org: Text(model.orgName).tag(choice)
              case .isPublic: Text("Anyone with the link").tag(choice)
              }
            }
          }.disabled(!model.loaded || model.orgOwned || (model.isPublic && !model.offers.isPublic))
          Text(model.generalNote).font(.caption).foregroundStyle(.secondary)
          if model.offers.isPublic && !model.externalSharing {
            Text("An org admin must turn on external app sharing first.")
              .font(.caption).foregroundStyle(.secondary)
          }
          if model.general == .org, let grant = model.orgGrant {
            HStack {
              Text("Access for \(model.orgName)")
              Spacer()
              accessMenu(grant)
            }
          }
          if model.isPublic {
            Text("⚠️ Public. Anyone can open this app.").foregroundStyle(QMTheme.warning)
          }
        }
      }
    }
    .disabled(model.busy).navigationTitle("Share app")
    .refreshable { if !model.busy { await model.load() } }
    .task {
      let company = identity?.companyName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      model.orgName = company.isEmpty ? "Your organization" : company
      await model.load()
    }
    .task(id: "\(search.query)|\(searchAttempt)") { await search.search() }
    .onDisappear { search.cancel() }
  }
}
