import SwiftUI

struct NativeSkill: Decodable, Identifiable {
  var usableInChat: Bool { !archived && (scope != "persona" || scopeId != nil) }
  struct Pack: Decodable {
    let packId: String
    let commit: String
    let upstreamName: String
  }
  struct Asset: Decodable, Identifiable {
    let path: String
    let executable: Bool?
    var id: String { path }
  }
  let resourceID: String?
  let name: String
  let description: String
  let body: String?
  let scope: String
  let shadowed: Bool?
  let editable: Bool?
  let scopeId: String?
  let status: String?
  let version: Int?
  let source: String?
  let pack: Pack?
  let assetCount: Int?
  let requiredCapabilities: [String]?
  let files: [Asset]?
  let createdBy: String?
  let updatedAt: Double?
  var id: String { resourceID ?? "\(scopeId ?? scope):\(name)" }
  var canEdit: Bool { editable == true && !(resourceID ?? "").isEmpty }
  var archived: Bool { status == "archived" }
  var shelf: String { scopeId ?? scope }
  var author: String? {
    guard pack == nil, var principal = createdBy?.trimmingCharacters(in: .whitespaces),
      !principal.hasPrefix("system:"), !principal.hasPrefix("pack:")
    else { return nil }
    if principal.hasPrefix("personal:") { principal.removeFirst("personal:".count) }
    let local = String(principal.prefix { $0 != "@" })
    guard !local.isEmpty, !local.hasPrefix("system:"), !local.hasPrefix("pack:") else {
      return nil
    }
    if local.contains(":") || UUID(uuidString: local) != nil { return "Unknown person" }
    return local.split(whereSeparator: { "._-".contains($0) }).map {
      $0.prefix(1).uppercased() + $0.dropFirst()
    }.joined(separator: " ")
  }
  func matches(_ query: String) -> Bool {
    let trimmed = query.trimmingCharacters(in: .whitespaces)
    let text = "\(name) \(description) \(pack.map { "pack \($0.upstreamName)" } ?? "")".lowercased()
    return (trimmed.hasPrefix("/") ? String(trimmed.dropFirst()) : trimmed).lowercased()
      .split(whereSeparator: \.isWhitespace).allSatisfy { text.contains($0) }
  }
  enum CodingKeys: String, CodingKey {
    case resourceID = "id"
    case name, description, body, scope, shadowed, editable, scopeId, status, version, source, pack,
      assetCount, requiredCapabilities, files, createdBy, updatedAt
  }
}

struct NativeSkillPlaces {
  let personalScope: String
  let orgName: String?
  let contexts: [WorkspaceContext]
  let personas: [String: String]
  private static let order = ["personal", "group", "channel", "persona", "team", "org"]
  func own(_ skill: NativeSkill) -> Bool {
    skill.scope == "personal" && skill.scopeId == personalScope
  }
  func label(_ skill: NativeSkill) -> String {
    let ref = skill.scopeId.map(ScopeKind.ref) ?? ""
    if own(skill) { return "Yours" }
    switch skill.scope {
    case "org": return orgName ?? "Organization"
    case "persona": return personas[ref] ?? "Bot"
    case "team": return "Team \(ref)"
    case "personal", "channel", "group":
      guard let scopeId = skill.scopeId else { break }
      if let context = contexts.first(where: { $0.scopeId == scopeId }) { return context.title }
      if skill.scope == "channel" { return "Shared channel" }
      return skill.scope == "group" ? "Group" : "Shared personal space"
    default: break
    }
    return skill.scope.isEmpty
      ? "Skills" : skill.scope.prefix(1).uppercased() + skill.scope.dropFirst()
  }
  func audience(_ skill: NativeSkill) -> String {
    if own(skill) { return "Only you" }
    switch skill.scope {
    case "org": return "Everyone at \(orgName ?? "your organization")"
    case "persona": return "Anyone using \(label(skill))"
    case "personal": return label(skill)
    default: return "Everyone in \(label(skill))"
    }
  }
  func shelves(_ skills: [NativeSkill]) -> [(key: String, label: String, skills: [NativeSkill])] {
    func rank(_ skill: NativeSkill) -> Int {
      own(skill) ? -1 : Self.order.firstIndex(of: skill.scope) ?? Self.order.count
    }
    return Dictionary(grouping: skills, by: \.shelf).values.map {
      (key: $0[0].shelf, label: label($0[0]), skills: $0)
    }.sorted {
      rank($0.skills[0]) != rank($1.skills[0])
        ? rank($0.skills[0]) < rank($1.skills[0])
        : $0.label.localizedCompare($1.label) == .orderedAscending
    }
  }
}
struct NativeSkillList: Decodable { let skills: [NativeSkill] }
struct NativeSkillResult: Decodable { let skill: NativeSkill }

@MainActor @Observable
final class SkillsModel {
  let client: APIClient
  let personalScope: String
  var skills: [NativeSkill] = []
  var contexts: [WorkspaceContext] = []
  var loaded = false
  var busy = false
  var error: String?
  private let loader = LoadGuard()
  var loading: Bool { loader.loading }
  var revision: UUID { loader.revision }
  init(client: APIClient, personalScope: String) {
    self.client = client
    self.personalScope = personalScope
  }
  var createContexts: [WorkspaceContext] {
    contexts.filter {
      $0.scopeId != personalScope
        && ($0.kind == "group" || ($0.kind == "channel" && $0.isPrivate == true))
    }
  }
  var personaNames: [String: String] = [:]
  func load(afterMutation: Bool = false) async {
    guard !busy || afterMutation else { return }
    await loader.run {
      async let result: NativeSkillList = try await client.fetch(
        "api/skills", query: [.init(name: "includeShadowed", value: "1")])
      async let scopes: WorkspaceContexts = try await client.fetch("api/contexts")
      return try await (result, scopes)
    } apply: { result, scopes in
      skills = result.skills.sorted {
        $0.name.localizedStandardCompare($1.name) == .orderedAscending
      }
      contexts = scopes.contexts
      loaded = true
      error = nil
    } failed: {
      error = $0.localizedDescription
    }
    if personaNames.isEmpty && skills.contains(where: { $0.scope == "persona" }) {
      struct Persona: Decodable {
        let id: String
        let name: String
      }
      struct Personas: Decodable { let personas: [Persona] }
      do {
        let result: Personas = try await client.fetch("api/personas")
        personaNames = Dictionary(
          result.personas.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
      } catch { Log.background.failure("Loading bot names for skills", error) }
    }
  }
  func variants(_ skill: NativeSkill) -> [NativeSkill] {
    guard skill.resourceID != nil, !skill.archived else { return [] }
    return skills.filter {
      $0.resourceID != nil && !$0.archived && $0.name == skill.name && $0.id != skill.id
    }
  }
  func places(orgName: String?) -> NativeSkillPlaces {
    NativeSkillPlaces(
      personalScope: personalScope, orgName: orgName, contexts: contexts, personas: personaNames)
  }
  func chat(_ draft: String, in scopeId: String?, user: String) -> ChatModel {
    let shared = contexts.first { $0.scopeId == scopeId && !$0.isPersonal }
    return .prefilled(
      draft, client: client, user: user, scopeId: shared?.scopeId ?? personalScope,
      channelName: shared?.name)
  }
  func use(_ skill: NativeSkill, user: String) async -> ChatModel? {
    let draft = "/\(skill.name) "
    guard skill.scope == "persona", let bot = skill.scopeId.map(ScopeKind.ref) else {
      return chat(draft, in: skill.scopeId, user: user)
    }
    guard !busy else { return nil }
    busy = true
    defer { busy = false }
    do {
      let created: ConversationUpdate = try await client.fetch(
        "api/sessions", body: ["scopeId": personalScope])
      let _: MutationReceipt = try await client.fetch(
        "api/sessions/\(created.session.id.apiComponent)/persona", body: ["personaId": bot],
        method: "PUT")
      let chat = ChatModel(
        conversation: created.session, client: client, user: user, knownSession: true)
      chat.draft = draft
      chat.saveDraft()
      error = nil
      return chat
    } catch {
      self.error =
        "Couldn’t start a chat with \(personaNames[bot] ?? "this bot"): \(error.localizedDescription)"
      return nil
    }
  }
  func mutate(path: String, method: String, body: [String: Any] = [:]) async -> Bool {
    guard !busy else { return false }
    busy = true
    loader.cancel()
    defer { busy = false }
    do {
      let _: MutationReceipt = try await client.fetch(path, body: body, method: method)
      await load(afterMutation: true)
      return true
    } catch {
      self.error = error.localizedDescription
      return false
    }
  }
}

struct NativeSkillsView: View {
  @State private var model: SkillsModel
  @State private var query = ""
  @State private var showArchived = false
  @State private var scope = "all"
  @State private var chat: ChatModel?
  @State private var creating = false
  init(client: APIClient, personalScope: String, scope: String? = nil) {
    _model = State(initialValue: SkillsModel(client: client, personalScope: personalScope))
    _scope = State(initialValue: scope ?? "all")
  }
  @Environment(\.qmIdentity) private var identity
  private var places: NativeSkillPlaces { model.places(orgName: identity?.companyName) }
  private func start(_ draft: String, in scopeId: String? = nil) {
    guard let identity else { return }
    chat = model.chat(draft, in: scopeId, user: identity.user)
  }
  private func use(_ skill: NativeSkill) async {
    guard let identity else { return }
    chat = await model.use(skill, user: identity.user) ?? chat
  }
  private func row(_ skill: NativeSkill) -> some View {
    let tags = [
      skill.pack == nil ? "" : "Pack",
      model.variants(skill).isEmpty
        ? ""
        : "Also in \(model.variants(skill).map(places.label).joined(separator: ", "))",
    ].filter { !$0.isEmpty }
    return NavigationLink {
      NativeSkillDetail(model: model, original: skill)
    } label: {
      VStack(alignment: .leading, spacing: 6) {
        Text("/\(skill.name)").font(.headline)
        Text(skill.description).font(.subheadline).foregroundStyle(.secondary).lineLimit(3)
        if !tags.isEmpty { Text(tags.joined(separator: " · ")).font(.caption) }
      }.padding(.vertical, 6)
    }
    .swipeActions(edge: .leading) {
      if skill.usableInChat {
        Button("Use in a chat", systemImage: "bubble.left") { Task { await use(skill) } }
          .disabled(model.busy)
      }
    }
  }
  var body: some View {
    let shelves = places.shelves(model.skills.filter { !$0.archived })
    let shelf = shelves.contains { $0.key == scope } ? scope : "all"
    let visible = model.skills.filter { (shelf == "all" || $0.shelf == shelf) && $0.matches(query) }
    let found = places.shelves(visible.filter { !$0.archived })
    let archived = model.skills.filter(\.archived)
    let shownArchived = showArchived ? visible.filter(\.archived) : []
    QMList {
      if shelves.count > 1 {
        Picker("Show skills from", selection: $scope) {
          Text("All \(model.skills.filter { !$0.archived && $0.matches(query) }.count)").tag("all")
          ForEach(shelves, id: \.key) { group in
            Text("\(group.label) \(group.skills.filter { $0.matches(query) }.count)").tag(
              group.key)
          }
        }
      }
      if let error = model.error {
        Text(error).foregroundStyle(.red)
        Button("Retry loading") { Task { await model.load() } }.disabled(model.loading)
      }
      if shelf != "all" || shelves.count < 2 {
        ForEach(found.flatMap(\.skills)) { row($0) }
      } else {
        ForEach(found, id: \.key) { group in
          Section("\(group.label) · \(group.skills.count)") { ForEach(group.skills) { row($0) } }
        }
      }
      if !archived.isEmpty {
        Section {
          ForEach(shownArchived) { row($0) }
        } header: {
          NativeHiddenToggle(noun: "archived", count: archived.count, isOn: $showArchived)
        }
      }
      if model.loading && !model.loaded && model.error == nil {
        NativeCollectionLoading(label: "Loading skills", symbol: "text.book.closed")
      } else if found.isEmpty && shownArchived.isEmpty && model.loaded && model.error == nil {
        let about = query.trimmingCharacters(in: .whitespaces)
        ContentUnavailableView {
          Label(
            about.isEmpty ? "No skills yet" : "Nothing matches “\(about)”",
            systemImage: "text.book.closed")
        } description: {
          if about.isEmpty {
            Text("Show QM how you like something done once, then call it by name in any chat.")
          }
        } actions: {
          Button(about.isEmpty ? "New skill" : "Teach QM “\(about)”") {
            start(about.isEmpty ? "Let's add a new skill that " : "Let's add a new skill: \(about)")
          }
        }
      }
      Section {
        Button("Write one by hand", systemImage: "pencil") { creating = true }
      } footer: {
        Text("Type / in any chat to use a skill.")
      }
    }
    .navigationTitle("Skills").searchable(text: $query, prompt: "Search skills")
    .scrollContentBackground(.hidden).background(QMTheme.paper)
    .toolbar {
      Button("New skill", systemImage: "plus") { start("Let's add a new skill that ") }
    }
    .modifier(
      NativeCollectionRefresh(
        active: model.loading && (model.loaded || model.error != nil) && !model.busy,
        label: "Refreshing skills")
    )
    .task { await model.load() }.refreshable { await model.load() }
    .navigationDestination(
      isPresented: Binding(get: { chat != nil }, set: { if !$0 { chat = nil } })
    ) {
      if let chat { ChatView(model: chat) }
    }
    .sheet(isPresented: $creating) {
      NativeSkillEditor(
        model: model, skill: nil,
        initialScope: model.createContexts.contains { $0.scopeId == shelf }
          ? shelf : model.personalScope)
    }
  }
}

struct NativeSkillDetail: View {
  @Bindable var model: SkillsModel
  let original: NativeSkill
  @State private var detail: NativeSkill?
  @State private var loader = LoadGuard()
  @State private var editing = false
  @State private var archive = false
  @State private var error: String?
  @State private var chat: ChatModel?
  @Environment(\.qmIdentity) private var identity
  private var skill: NativeSkill {
    detail ?? model.skills.first { $0.id == original.id } ?? original
  }
  private var places: NativeSkillPlaces { model.places(orgName: identity?.companyName) }
  var body: some View {
    QMList {
      Section("Description") { Text(skill.description).textSelection(.enabled) }
      Section("Instructions") {
        if let body = skill.body {
          Text(body).textSelection(.enabled)
        } else if loader.loading && error == nil {
          NativeParagraphLoading(label: "Loading instructions")
        } else if error == nil {
          Text("Instructions are not included in this skill listing.").foregroundStyle(.secondary)
        }
        if let error {
          Text(error).foregroundStyle(.red)
          Button("Try again") { Task { await load() } }
        }
      }
      Section("Details") {
        LabeledContent("Available to", value: places.audience(skill))
        LabeledContent("Version") {
          VStack(alignment: .trailing) {
            Text(
              "v\(skill.version ?? 1)\(detail?.updatedAt.map { " · edited \(Date(timeIntervalSince1970: $0 / 1000).formatted(.relative(presentation: .named)))" } ?? "")"
            )
            if let author = skill.author { Text("Added by \(author)").font(.caption) }
          }
        }
        if let pack = skill.pack {
          LabeledContent("From") {
            VStack(alignment: .trailing) {
              Text("A skill pack")
              Text("\(pack.upstreamName) at \(pack.commit.prefix(7))").font(.caption)
            }
          }
        }
        if let needs = skill.requiredCapabilities, !needs.isEmpty {
          LabeledContent("Needs", value: needs.joined(separator: ", "))
        }
        if skill.files?.isEmpty != false, detail == nil, let count = skill.assetCount, count > 0 {
          LabeledContent("Files", value: "\(count) bundled")
        }
      }
      if let files = skill.files, !files.isEmpty {
        Section("Files") {
          ForEach(files) { file in
            Label(file.path, systemImage: file.executable == true ? "terminal" : "doc")
          }
        }
      }
      if !model.variants(skill).isEmpty {
        Section {
          ForEach(model.variants(skill)) { variant in
            NavigationLink(places.label(variant)) {
              NativeSkillDetail(model: model, original: variant)
            }
          }
        } header: {
          Text("Also in")
        } footer: {
          Text("QM uses the one closest to the conversation.")
        }
      }
      if skill.usableInChat, let identity {
        Button {
          Task { chat = await model.use(skill, user: identity.user) ?? chat }
        } label: {
          NativeActionLabel(
            title: "Use in a chat", busyTitle: "Starting chat…",
            busy: model.busy && skill.scope == "persona")
        }.disabled(model.busy)
      }
      if let error = model.error { Text(error).foregroundStyle(.red) }
      if skill.canEdit {
        Section {
          Button("Edit skill", systemImage: "pencil") { editing = true }.disabled(
            skill.body == nil || skill.status == "archived")
          Button(
            skill.status == "archived" ? "Restore skill" : "Archive skill",
            role: skill.status == "archived" ? nil : .destructive
          ) { archive = true }
        }.disabled(model.busy)
      }
    }
    .navigationTitle("/\(skill.name)").navigationBarTitleDisplayMode(.inline)
    .scrollContentBackground(.hidden).background(QMTheme.paper)
    .modifier(
      NativeCollectionRefresh(
        active: loader.loading && (detail != nil || skill.body != nil || error != nil),
        label: "Refreshing skill")
    )
    .task { await load() }.refreshable { await load() }
    .navigationDestination(
      isPresented: Binding(get: { chat != nil }, set: { if !$0 { chat = nil } })
    ) {
      if let chat { ChatView(model: chat) }
    }
    .sheet(isPresented: $editing, onDismiss: { Task { await load() } }) {
      NativeSkillEditor(
        model: model, skill: skill, initialScope: skill.scopeId ?? model.personalScope)
    }
    .confirmationDialog(
      skill.status == "archived" ? "Restore this skill?" : "Archive this skill?",
      isPresented: $archive
    ) {
      Button(
        skill.status == "archived" ? "Restore" : "Archive",
        role: skill.status == "archived" ? nil : .destructive
      ) {
        Task {
          guard let id = skill.resourceID else { return }
          let restore = skill.status == "archived"
          if await model.mutate(
            path: "api/skills/\(id.apiComponent)" + (restore ? "/restore" : ""),
            method: restore ? "POST" : "DELETE")
          {
            await load()
          }
        }
      }
    } message: {
      Text(
        skill.status == "archived"
          ? "This version will become available in its scope again."
          : "This version will stop being available in its scope. A broader version may take its place. Its history and assets are kept."
      )
    }
  }
  private func load() async {
    guard let id = original.resourceID else { return }
    let mutation = model.revision
    await loader.run {
      try await model.client.fetch("api/skills/\(id.apiComponent)") as NativeSkillResult
    } apply: { result in
      guard model.revision == mutation else { return }
      detail = result.skill
      error = nil
    } failed: {
      if model.revision == mutation { error = $0.localizedDescription }
    }
  }
}

struct NativeSkillEditor: View {
  @Bindable var model: SkillsModel
  let skill: NativeSkill?
  @Environment(\.dismiss) private var dismiss
  @State private var name: String
  @State private var description: String
  @State private var bodyText: String
  @State private var scope: String
  @State private var reviewing = false
  @State private var discard = false
  init(model: SkillsModel, skill: NativeSkill?, initialScope: String) {
    self.model = model
    self.skill = skill
    _name = State(initialValue: skill?.name ?? "")
    _description = State(initialValue: skill?.description ?? "")
    _bodyText = State(initialValue: skill?.body ?? "")
    _scope = State(initialValue: initialScope)
  }
  private var dirty: Bool {
    name != (skill?.name ?? "") || description != (skill?.description ?? "")
      || bodyText != (skill?.body ?? "")
  }
  private var shared: Bool { ScopeKind(scopeId: scope) != .personal }
  var body: some View {
    NavigationStack {
      QMForm {
        if reviewing {
          Section("Review shared instructions") {
            Text(
              "These instructions will be available to everyone with access to \(model.contexts.first { $0.scopeId == scope }?.title ?? scope)."
            )
            Text("/\(name)").font(.headline)
            Text(description)
            Text(bodyText).textSelection(.enabled)
          }
          Button("Back to editing") { reviewing = false }
        } else {
          Section("Skill") {
            TextField("Name", text: $name).textInputAutocapitalization(.never)
              .autocorrectionDisabled().disabled(skill != nil)
            TextField("Description", text: $description, axis: .vertical)
            if skill == nil {
              Picker("Scope", selection: $scope) {
                Text("Personal (only you)").tag(model.personalScope)
                ForEach(model.createContexts) { Text($0.title).tag($0.scopeId) }
              }
            }
          }
          Section("Instructions") { TextEditor(text: $bodyText).frame(minHeight: 250) }
        }
        if let error = model.error { Text(error).foregroundStyle(.red) }
      }
      .disabled(model.busy).navigationTitle(skill == nil ? "Create skill" : "Edit skill")
      .modifier(
        NativeCollectionRefresh(
          active: skill == nil && model.loading && !model.busy, label: "Loading skill scopes")
      )
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { if dirty { discard = true } else { dismiss() } }.disabled(model.busy)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button {
            if shared && !reviewing { reviewing = true } else { Task { await save() } }
          } label: {
            NativeActionLabel(
              title: shared && !reviewing ? "Review" : "Save", busyTitle: "Saving…",
              busy: model.busy, compact: true)
          }.disabled(
            model.busy
              || [name, description, bodyText].contains {
                $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
              })
        }
      }
      .interactiveDismissDisabled(model.busy || dirty)
      .confirmationDialog("Discard your edits?", isPresented: $discard) {
        Button("Discard", role: .destructive) { dismiss() }
      }
    }
  }
  private func save() async {
    let path = skill?.resourceID.map { "api/skills/\($0.apiComponent)" } ?? "api/skills"
    var payload: [String: Any] = ["description": description, "body": bodyText]
    if skill == nil {
      payload["name"] = name.trimmingCharacters(in: .whitespacesAndNewlines)
      payload["scopeId"] = scope
    }
    if await model.mutate(path: path, method: skill == nil ? "POST" : "PUT", body: payload) {
      dismiss()
    }
  }
}

struct ComposerSkillsView: View {
  let client: APIClient
  let onSelect: (NativeSkill) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var skills: [NativeSkill] = []
  @State private var query = ""
  @State private var loading = true
  @State private var error: String?
  @State private var retry = 0

  private var matches: [NativeSkill] {
    skills.filter {
      query.isEmpty || $0.name.localizedCaseInsensitiveContains(query)
        || $0.description.localizedCaseInsensitiveContains(query)
    }
  }

  var body: some View {
    NavigationStack {
      QMList {
        if loading && skills.isEmpty && error == nil {
          NativeCollectionLoading(label: "Loading skills", symbol: "text.book.closed")
        }
        ForEach(matches) { skill in
          Button {
            onSelect(skill)
            dismiss()
          } label: {
            VStack(alignment: .leading, spacing: 5) {
              Text("/\(skill.name)").font(.body.weight(.medium))
              Text(skill.description).font(.subheadline).foregroundStyle(.secondary).lineLimit(3)
            }.padding(.vertical, 6).frame(maxWidth: .infinity, alignment: .leading)
          }.listRowBackground(QMTheme.paper)
        }
      }
      .scrollContentBackground(.hidden).background(QMTheme.paper)
      .navigationTitle("Use a skill").navigationBarTitleDisplayMode(.inline)
      .searchable(text: $query, prompt: "Find a skill")
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
      }
      .overlay {
        if let error {
          ContentUnavailableView {
            Label("Couldn’t load skills", systemImage: "wifi.exclamationmark")
          } description: {
            Text(error)
          } actions: {
            Button("Try again") { retry += 1 }
          }
        } else if !loading && matches.isEmpty {
          ContentUnavailableView(
            query.isEmpty ? "No skills available" : "No matching skills",
            systemImage: "text.book.closed",
            description: Text(
              query.isEmpty
                ? "Add skills from Browse to reuse instructions."
                : "Try another name or description."))
        }
      }
      .task(id: retry) {
        loading = true
        error = nil
        defer { loading = false }
        do {
          let response: NativeSkillList = try await client.fetch("api/skills")
          try Task.checkCancellation()
          skills = response.skills.filter { $0.status != "archived" }.sorted {
            $0.name.localizedStandardCompare($1.name) == .orderedAscending
          }
        } catch {
          if !Task.isCancelled { self.error = error.localizedDescription }
        }
      }
    }
  }
}

struct NativeSkillCompletion {
  static func query(in draft: String) -> String? {
    guard let range = draft.range(of: #"(^|\s)/[a-zA-Z0-9_-]*$"#, options: .regularExpression),
      let slash = draft[range].lastIndex(of: "/")
    else { return nil }
    return String(draft[draft.index(after: slash)...])
  }

  static func inserting(_ name: String, into draft: String) -> String {
    guard query(in: draft) != nil, let slash = draft.lastIndex(of: "/") else {
      return "/\(name) " + draft
    }
    return String(draft[..<slash]) + "/\(name) "
  }
}

struct NativeSkillSuggestions: View {
  let client: APIClient
  @Binding var draft: String
  @State private var skills: [NativeSkill]?
  @State private var loader = LoadGuard()
  @State private var failed = false
  @State private var retry = 0

  private var query: String? { NativeSkillCompletion.query(in: draft) }
  private var matches: [NativeSkill] {
    guard let query else { return [] }
    return (skills ?? []).filter {
      query.isEmpty || $0.name.localizedCaseInsensitiveContains(query)
    }.sorted {
      let first = $0.name.lowercased().hasPrefix(query.lowercased())
      let second = $1.name.lowercased().hasPrefix(query.lowercased())
      return first == second
        ? $0.name.localizedStandardCompare($1.name) == .orderedAscending : first
    }
  }

  var body: some View {
    VStack(spacing: 0) {
      if query != nil {
        if loader.loading {
          VStack(alignment: .leading, spacing: 10) {
            NativeCollectionLoading(label: "Loading skills", symbol: "text.book.closed", rows: 1)
          }.padding(12).padding(.bottom, 10)
        } else if failed {
          HStack {
            Text("Couldn’t load skills").font(.footnote).foregroundStyle(.secondary)
            Spacer()
            Button("Try again") { retry += 1 }.font(.footnote)
          }.padding(12).padding(.bottom, 10)
        } else if !matches.isEmpty {
          ScrollView {
            VStack(spacing: 0) {
              ForEach(matches.prefix(8)) { skill in
                Button {
                  draft = NativeSkillCompletion.inserting(skill.name, into: draft)
                } label: {
                  HStack(alignment: .top, spacing: 10) {
                    Image(systemName: "text.book.closed").padding(.top, 2)
                    VStack(alignment: .leading, spacing: 3) {
                      Text("/\(skill.name)").font(.subheadline.weight(.medium))
                      Text(skill.description).font(.caption).foregroundStyle(.secondary).lineLimit(
                        2)
                    }
                    Spacer(minLength: 0)
                  }
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .padding(12).contentShape(Rectangle())
                }.buttonStyle(.plain)
              }
            }
          }
          .frame(maxHeight: 180)
          .composerStripChrome()
          .padding(.bottom, 10)

        }
      }
    }
    .task(id: "\(query != nil):\(retry)") { await load() }
  }

  private func load() async {
    guard query != nil, skills == nil else {
      loader.cancel()
      return
    }
    failed = false
    await loader.run {
      try await client.fetch("api/skills") as NativeSkillList
    } apply: { result in
      skills = result.skills.filter { $0.status != "archived" }
    } failed: { _ in
      failed = true
    }
  }
}
