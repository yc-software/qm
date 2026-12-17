import SwiftUI

struct NativeApp: Decodable, Identifiable {
  struct Version: Decodable, Identifiable {
    let version: Int
    let createdAt: Double
    var id: Int { version }
  }
  let id: String
  let status: String?
  let ownerScopeId: String?
  let createdBy: String?
  let ownerName: String?
  let createdByName: String?
  let ownedByCreator: Bool?
  let createdInScope: String?
  let currentVersion: Int?
  let appliedVersion: Int?
  let webUrl: String?
  let name: String?
  let displayName: String?
  let permission: String?
  let canShare: Bool?
  let embedAncestors: [String]?
  let versions: [Version]?
  var title: String {
    [displayName, name].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.first {
      !$0.isEmpty
    } ?? id
  }
  var canManage: Bool { permission == "write" }
  var statusLabel: String {
    if status == "running", let appliedVersion, let currentVersion, appliedVersion != currentVersion
    {
      return "Deploying"
    }
    let status = status ?? "unknown"
    return status.prefix(1).localizedUppercase + status.dropFirst()
  }
  var latestAt: Double {
    versions?.first { $0.version == (appliedVersion ?? currentVersion) }?.createdAt
      ?? versions?.last?.createdAt ?? 0
  }
  func ownerLabel(user: String) -> String {
    guard let ownerScopeId else { return "Shared context" }
    if ownedByCreator == true && createdBy == user { return "Owned by you" }
    switch ScopeKind(scopeId: ownerScopeId) {
    case .personal: return "Owned by \(ownerName ?? ScopeKind.ref(ownerScopeId))"
    case .org: return "Organization"
    default: return "Shared context"
    }
  }
  func matches(_ query: String) -> Bool {
    let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
    return query.isEmpty
      || [title, name ?? id, createdBy, createdInScope, ownerScopeId, status].contains {
        $0?.localizedCaseInsensitiveContains(query) == true
      }
  }
  static func newestFirst(_ a: NativeApp, _ b: NativeApp) -> Bool {
    a.latestAt != b.latestAt
      ? a.latestAt > b.latestAt : a.title.localizedStandardCompare(b.title) == .orderedAscending
  }
  static func emptyMessage(tab: String) -> String {
    tab == "Shared"
      ? "No apps shared with you"
      : tab == "Archived" ? "Nothing archived" : "No apps of your own yet"
  }
  func tab(user: String) -> String {
    if status == "archived" { return "Archived" }
    return ownerScopeId == "personal:\(user)"
      || (ownerScopeId.flatMap(ScopeKind.init(scopeId:)) != .personal && createdBy == user)
      ? "Yours" : "Shared"
  }
  func url(base: URL) -> URL? {
    guard let webUrl, let url = URL(string: webUrl, relativeTo: base)?.absoluteURL,
      ["https", "http"].contains(url.scheme ?? ""), url.user == nil, url.password == nil
    else { return nil }
    return url
  }
  static func parseEmbedAncestors(_ text: String) -> [String] {
    var origins: [String] = []
    for line in text.split(whereSeparator: \.isNewline) {
      let origin = line.trimmingCharacters(in: .whitespaces)
      if !origin.isEmpty && !origins.contains(origin) { origins.append(origin) }
    }
    return origins
  }
}
struct NativeAppList: Decodable { let apps: [NativeApp] }
struct NativeAppResult: Decodable { let app: NativeApp }

struct NativeAppsView: View {
  let client: APIClient
  let user: String
  let scope: String?
  @State private var pins: AppPinsModel
  @State private var apps: [NativeApp] = []
  @State private var tab = "Yours"
  @State private var query = ""
  @State private var error: String?
  @State private var loading = true
  private var filtered: [NativeApp] {
    apps.filter {
      $0.tab(user: user) == tab
        && (scope == nil || $0.ownerScopeId == scope || $0.createdInScope == scope)
        && $0.matches(query)
    }
    .sorted(by: NativeApp.newestFirst)
  }
  init(client: APIClient, user: String, scope: String? = nil) {
    self.client = client
    self.user = user
    self.scope = scope
    _pins = State(initialValue: AppPinsModel(client: client))
  }
  private var tabCounts: [String: Int] {
    Dictionary(
      grouping: apps.filter {
        scope == nil || $0.ownerScopeId == scope || $0.createdInScope == scope
      }
    ) { $0.tab(user: user) }.mapValues(\.count)
  }
  var body: some View {
    QMList {
      NativeCountedTabs(
        counts: ["Yours", "Shared", "Archived"].map { ($0, tabCounts[$0] ?? 0) }, selection: $tab)
      if let error {
        Text(error).foregroundStyle(.red)
        Button("Try again") { Task { await load() } }.disabled(loading)
      }
      ForEach(filtered) { app in
        NavigationLink {
          NativeAppDetail(client: client, user: user, original: app)
        } label: {
          VStack(alignment: .leading, spacing: 6) {
            Text(app.title).font(.headline)
            Text("\(app.statusLabel) · \(app.canManage ? "Can manage" : "Can view")").font(
              .caption
            ).foregroundStyle(.secondary)
          }.padding(.vertical, 8)
        }
        .swipeActions(edge: .leading) { NativeAppPinButton(app: app, pins: pins) }
      }
      if let error = pins.error { Text(error).foregroundStyle(.red) }
      if loading && apps.isEmpty {
        NativeAppCollectionLoading(label: "Loading apps…")
      } else if filtered.isEmpty && !loading && error == nil {
        if !query.isEmpty {
          ContentUnavailableView.search(text: query)
        } else {
          ContentUnavailableView(
            NativeApp.emptyMessage(tab: tab), systemImage: "square.stack.3d.up")
        }
      }
    }
    .navigationTitle("Apps").searchable(text: $query)
    .scrollContentBackground(.hidden).background(QMTheme.paper)
    .task { await load() }.refreshable { await load() }
    .task { await pins.load() }.appPinReplacement(pins)
  }
  private func load() async {
    loading = true
    defer { loading = false }
    do {
      let result: NativeAppList = try await client.fetch("api/apps")
      try Task.checkCancellation()
      apps = result.apps
      error = nil
    } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
  }
}

struct NativeAppPinButton: View {
  let app: NativeApp
  let pins: AppPinsModel
  var body: some View {
    let pinned = pins.pin(for: app.id) != nil
    if pinned || app.status != "archived" {
      Button(pinned ? "Unpin" : "Pin", systemImage: pinned ? "pin.slash" : "pin") {
        Task { await pins.toggle(appId: app.id, title: app.title) }
      }.disabled(pins.busy)
    }
  }
}

struct NativeAppDetail: View {
  let client: APIClient
  let user: String
  let original: NativeApp
  @State private var pins: AppPinsModel
  @State private var current: NativeApp?
  @State private var loader = LoadGuard()
  @State private var error: String?
  @State private var busy = false
  @State private var mutationAction: String?
  @State private var name = ""
  @State private var editingName = false
  @State private var slug = ""
  @State private var editingSlug = false
  @State private var editingEmbed = false
  @State private var archive = false
  @State private var notice: String?
  @State private var visibleVersions = 10
  private var app: NativeApp { current ?? original }
  init(client: APIClient, user: String, original: NativeApp) {
    self.client = client
    self.user = user
    self.original = original
    _pins = State(initialValue: AppPinsModel(client: client))
  }
  private var versions: [NativeApp.Version] {
    (app.versions ?? []).sorted { $0.version > $1.version }
  }
  var body: some View {
    QMList {
      Section {
        LabeledContent("Status", value: app.statusLabel)
        LabeledContent(
          "Live", value: "v\((app.appliedVersion ?? app.currentVersion).map(String.init) ?? "—")")
        if let latest = app.currentVersion, let applied = app.appliedVersion, latest != applied {
          LabeledContent("Latest", value: "v\(latest)")
        }
        if app.latestAt > 0 {
          LabeledContent("Updated") {
            Text(
              Date(timeIntervalSince1970: app.latestAt / 1000).formatted(
                .relative(presentation: .named)))
          }
        }
        if let url = app.url(base: client.baseURL) {
          if app.status == "running" { Link("Open app in browser", destination: url) }
          ShareLink("Share app URL", item: url)
        }
        if app.canShare == true {
          NavigationLink("Share") { NativeAppPermissions(client: client, app: app) }
        }
        NativeAppPinButton(app: app, pins: pins)
        if let error = pins.error { Text(error).foregroundStyle(.red) }
        Text(app.ownerLabel(user: user))
        if let createdBy = app.createdBy, app.ownedByCreator != true {
          Text("Created by \(app.createdByName ?? createdBy)")
        }
      }
      if let error { Text(error).foregroundStyle(.red) }
      if let notice {
        HStack {
          Text(notice)
          Spacer()
          if app.status == "archived" && !busy {
            Button("Undo") { Task { await mutate("restore") } }
          }
        }
      }
      if app.canManage {
        Section("Settings") {
          Button {
            if mutationAction != "display-name" { name = app.displayName ?? "" }
            editingName = true
          } label: {
            NativeActionLabel(
              title: "Edit display name", busyTitle: "Saving…",
              busy: busy && mutationAction == "display-name")
          }
          Button {
            if mutationAction != "name" { slug = app.name ?? app.id }
            editingSlug = true
          } label: {
            NativeActionLabel(
              title: "Change app URL", busyTitle: "Saving…",
              busy: busy && mutationAction == "name")
          }
          Button {
            editingEmbed = true
          } label: {
            VStack(alignment: .leading, spacing: 4) {
              NativeActionLabel(
                title: "Allowed embedding sites", busyTitle: "Saving…",
                busy: busy && mutationAction == "embed-ancestors")
              Text(
                (app.embedAncestors ?? []).isEmpty
                  ? "Not embeddable" : (app.embedAncestors ?? []).joined(separator: ", ")
              )
              .font(.subheadline).foregroundStyle(.secondary)
              .fixedSize(horizontal: false, vertical: true)
            }
          }
          Button(role: app.status == "archived" ? nil : .destructive) {
            if app.status == "archived" {
              Task { await mutate("restore") }
            } else {
              archive = true
            }
          } label: {
            NativeActionLabel(
              title: app.status == "archived" ? "Restore app" : "Archive app",
              busyTitle: mutationAction == "restore" ? "Restoring…" : "Archiving…",
              busy: busy && (mutationAction == "restore" || mutationAction == "archive"))
          }
        }.disabled(busy)
      }
      Section("Version history") {
        ForEach(versions.prefix(visibleVersions)) { version in
          LabeledContent {
            Text(
              Date(timeIntervalSince1970: version.createdAt / 1000).formatted(
                date: .abbreviated, time: .shortened))
          } label: {
            HStack {
              Text("v\(version.version)").font(.headline)
              if version.version == app.appliedVersion {
                Text("Live").font(.caption.bold()).foregroundStyle(.green)
              } else if version.version == app.currentVersion {
                Text("Latest").font(.caption.bold()).foregroundStyle(.secondary)
              }
            }
          }
        }
        if versions.count > visibleVersions {
          Button("Show older versions") { visibleVersions += 10 }
        }
        if app.versions?.isEmpty != false && error == nil {
          if loader.loading || current == nil {
            NativeAppCollectionLoading(label: "Loading version history…")
          } else {
            Text("No version history available.").foregroundStyle(.secondary)
          }
        }
      }
    }
    .navigationTitle(app.title).navigationBarTitleDisplayMode(.inline)
    .scrollContentBackground(.hidden).background(QMTheme.paper)
    .task { await load() }.refreshable { await load() }
    .task { await pins.load() }.appPinReplacement(pins)
    .alert("Display name", isPresented: $editingName) {
      TextField("Name", text: $name)
      Button("Cancel", role: .cancel) {}
      Button("Save") {
        Task {
          await mutate(
            "display-name",
            body: ["displayName": name.trimmingCharacters(in: .whitespacesAndNewlines)])
        }
      }
    }
    .sheet(isPresented: $editingEmbed) {
      NativeAppEmbedSites(origins: app.embedAncestors ?? []) { origins in
        await mutate("embed-ancestors", body: ["embedAncestors": origins]) ? nil : error
      }
    }
    .alert("Change app URL", isPresented: $editingSlug) {
      TextField("URL slug", text: $slug).textInputAutocapitalization(.never)
        .autocorrectionDisabled()
      Button("Cancel", role: .cancel) {}
      Button("Change URL") {
        Task {
          await mutate("name", body: ["name": slug.trimmingCharacters(in: .whitespacesAndNewlines)])
        }
      }.disabled(slug.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    } message: {
      Text("Existing links will stop working. They do not redirect to the new URL.")
    }
    .confirmationDialog("Archive \(app.title)?", isPresented: $archive) {
      Button("Archive and take offline", role: .destructive) { Task { await mutate("archive") } }
    } message: {
      Text(
        "This takes the app offline immediately, so its current URL will stop working. Its source and version history are kept, and you can restore it later."
      )
    }
  }
  @discardableResult
  private func load(afterMutation: Bool = false) async -> Bool {
    guard !busy || afterMutation else { return false }
    return await loader.run {
      try await client.fetch("api/apps/\(original.id.apiComponent)")
        as NativeAppResult
    } apply: { result in
      current = result.app
      error = nil
    } failed: {
      error = $0.localizedDescription
    }
  }
  @discardableResult
  private func mutate(_ action: String, body: [String: Any] = [:]) async -> Bool {
    guard !busy else { return false }
    busy = true
    mutationAction = action
    loader.cancel()
    defer { busy = false }
    do {
      let _: MutationReceipt = try await client.fetch(
        "api/apps/\(app.id.apiComponent)/\(action)", body: body)
      notice =
        action == "archive"
        ? "\(app.title) is offline and archived."
        : action == "restore" ? "\(app.title) is restored and running." : nil
      if await load(afterMutation: true) { mutationAction = nil }
      return true
    } catch {
      self.error = error.localizedDescription
      return false
    }
  }
}

struct NativeAppEmbedSites: View {
  let save: ([String]) async -> String?
  @Environment(\.dismiss) private var dismiss
  @State private var text: String
  @State private var busy = false
  @State private var error: String?
  init(origins: [String], save: @escaping ([String]) async -> String?) {
    self.save = save
    _text = State(initialValue: origins.joined(separator: "\n"))
  }
  var body: some View {
    NavigationStack {
      QMForm {
        Section("Allowed embedding sites") {
          TextEditor(text: $text).font(.body.monospaced()).frame(minHeight: 140)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
          Text(
            "One https origin per line, like https://tools.example.com or https://*.example.com. Leave empty to stop other sites from embedding this app."
          ).font(.caption)
        }
        if let error { Text(error).foregroundStyle(.red) }
      }
      .disabled(busy).navigationTitle("Embedding")
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }.disabled(busy)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button {
            Task {
              busy = true
              defer { busy = false }
              error = await save(NativeApp.parseEmbedAncestors(text))
              if error == nil { dismiss() }
            }
          } label: {
            NativeActionLabel(title: "Save", busyTitle: "Saving…", busy: busy, compact: true)
          }.disabled(busy)
        }
      }.interactiveDismissDisabled(busy)
    }
  }
}
