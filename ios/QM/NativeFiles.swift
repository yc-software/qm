import SwiftUI
import UniformTypeIdentifiers

struct WorkspaceFile: Decodable, Identifiable, Hashable {
  let id: String
  let name: String
  let mimetype: String
  let sizeBytes: Int64
  let direction: String
  let createdAt: Double
  let createdInScope: String?
  let ownerScopeId: String?
  let openable: Bool
  var shared = false

  enum CodingKeys: String, CodingKey {
    case id, name, mimetype, sizeBytes, direction, createdAt, createdInScope, ownerScopeId, openable
  }

  static let facets = ["Images", "Documents", "Data", "Code", "Audio & video", "Other"]
  static let sources = ["Made by QM", "Added", "Shared with you"]
  private static let codeExtensions = Set(
    "json jsonl yaml yml toml ini cfg conf xml css scss less js jsx mjs cjs ts tsx py rb go rs java c h cpp hpp cs swift kt sh bash zsh sql graphql gql vue svelte r lua php pl ex exs erl clj diff patch"
      .split(separator: " ").map(String.init))
  private static let renderableImages: Set = [
    "image/png", "image/jpeg", "image/jpg", "image/pjpeg", "image/gif", "image/webp", "image/avif",
    "image/bmp", "image/apng", "image/x-icon", "image/vnd.microsoft.icon", "image/x-ms-bmp",
  ]
  private static let lookByExtension: [String: String] = Dictionary(
    uniqueKeysWithValues: [
      ("Data", "xls xlsx ods numbers"),
      ("Documents", "ppt pptx key odp doc docx odt rtf pages pdf"),
      ("Other", "zip tar gz tgz rar 7z"),
    ].flatMap { facet, list in list.split(separator: " ").map { (String($0), facet) } })

  var facet: String {
    let mime =
      mimetype.split(separator: ";", maxSplits: 1).first.map {
        $0.trimmingCharacters(in: .whitespaces).lowercased()
      } ?? ""
    let dot = name.lastIndex(of: ".")
    let ext =
      dot.map { $0 > name.startIndex ? name[name.index(after: $0)...].lowercased() : "" } ?? ""
    let code =
      Self.codeExtensions.contains(ext)
      || ["dockerfile", "makefile", ".gitignore", ".env"].contains(name.lowercased())
    if mime == "image/svg+xml" || (mime.isEmpty && ext == "svg") { return "Images" }
    if mime == "application/pdf" || (mime.isEmpty && ext == "pdf") { return "Documents" }
    if ["md", "markdown", "htm", "html"].contains(ext)
      || ["text/markdown", "text/html"].contains(mime)
    {
      return "Documents"
    }
    if ["csv", "tsv"].contains(ext) || ["text/csv", "text/tab-separated-values"].contains(mime) {
      return "Data"
    }
    let subtype = mime.hasPrefix("application/") ? String(mime.dropFirst(12)) : ""
    if ["txt", "text", "log"].contains(ext) || code || mime.hasPrefix("text/")
      || ["json", "yaml", "x-yaml", "toml", "xml", "javascript", "x-sh"].contains(subtype)
      || (!subtype.contains("/")
        && ["+json", "+xml"].contains(where: { subtype.dropFirst().hasSuffix($0) }))
    {
      return code ? "Code" : "Documents"
    }
    if Self.renderableImages.contains(mime) { return "Images" }
    if mime.hasPrefix("video/") || mime.hasPrefix("audio/") { return "Audio & video" }
    if (mime.isEmpty || mime == "application/octet-stream")
      && "mp4 m4v mov webm ogv mp3 m4a aac wav oga ogg opus flac".split(separator: " ").contains(
        where: { $0 == ext })
    {
      return "Audio & video"
    }
    return Self.lookByExtension[ext] ?? "Other"
  }
  var icon: String {
    switch facet {
    case "Images": "photo"
    case "Audio & video": mimetype.hasPrefix("audio/") ? "waveform" : "film"
    default: "doc"
    }
  }
  var source: String { Self.sources[shared ? 2 : direction == "out" ? 0 : 1] }
  func matches(_ query: String) -> Bool {
    let haystack = "\(name) \(mimetype)".lowercased()
    return query.lowercased().split(separator: " ").allSatisfy { haystack.contains($0) }
  }
  var when: String {
    let made = Date(timeIntervalSince1970: createdAt / 1000)
    let calendar = Calendar.current
    if let start = calendar.date(byAdding: .day, value: -6, to: calendar.startOfDay(for: .now)),
      made >= start
    {
      return made.formatted(.relative(presentation: .named))
    }
    return calendar.isDate(made, equalTo: .now, toGranularity: .year)
      ? made.formatted(.dateTime.month(.abbreviated).day())
      : made.formatted(.dateTime.month(.abbreviated).day().year())
  }
  static func shelves(_ files: [WorkspaceFile], now: Date = .now) -> [(String, [WorkspaceFile])] {
    let calendar = Calendar.current
    let today = calendar.startOfDay(for: now)
    var order: [String] = []
    var shelves: [String: [WorkspaceFile]] = [:]
    for file in files {
      let made = Date(timeIntervalSince1970: file.createdAt / 1000)
      let back =
        calendar.dateComponents([.day], from: calendar.startOfDay(for: made), to: today).day ?? 0
      let label =
        back <= 0
        ? "Today"
        : back == 1
          ? "Yesterday"
          : back <= 6
            ? "Previous 7 days"
            : back <= 29
              ? "Previous 30 days"
              : calendar.isDate(made, equalTo: now, toGranularity: .year)
                ? made.formatted(.dateTime.month(.wide))
                : made.formatted(.dateTime.month(.wide).year())
      if shelves[label] == nil { order.append(label) }
      shelves[label, default: []].append(file)
    }
    return order.map { ($0, shelves[$0]!) }
  }
}

struct WorkspaceFilePage: Decodable {
  let owned: [WorkspaceFile]?
  let shared: [WorkspaceFile]?
  let nextCursor: String?
  var files: [WorkspaceFile] {
    (owned ?? [])
      + (shared ?? []).map { file in
        var file = file
        file.shared = true
        return file
      }
  }
}

@MainActor @Observable
final class WorkspaceFilesModel {
  struct Upload: Identifiable {
    let id = UUID()
    let source: AttachmentSource
    var sending = false
  }
  let client: APIClient
  let scope: String?
  var files: [WorkspaceFile] = []
  var loaded = false
  var nextCursor: String?
  var uploads: [Upload] = []
  var uploading: Bool { !uploads.isEmpty }
  var filtering = false
  var error: String?
  private let loader = LoadGuard()
  var loading: Bool {
    get { loader.loading }
    set { loader.loading = newValue }
  }
  private var visited: Set<String> = []

  init(client: APIClient, scope: String?) {
    self.client = client
    self.scope = scope
  }

  func load(reset: Bool = false) async {
    if loading && !reset { return }
    if !reset && nextCursor == nil { return }
    if reset { visited = [] }
    let cursor = reset ? nil : nextCursor
    var query = [URLQueryItem(name: "limit", value: "60")]
    if let scope { query.append(.init(name: "scope", value: scope)) }
    if let cursor { query.append(.init(name: "cursor", value: cursor)) }
    let loaded = await loader.run(restart: reset) {
      try await client.fetch("api/files", query: query) as WorkspaceFilePage
    } apply: { result in
      if reset { files = [] }
      var ids = Set(files.map(\.id))
      files.append(contentsOf: result.files.filter { ids.insert($0.id).inserted })
      if let cursor { visited.insert(cursor) }
      if let next = result.nextCursor, visited.contains(next) {
        nextCursor = nil
        throw QMError.message("The file list did not advance. Pull to refresh and try again.")
      }
      nextCursor = result.nextCursor
      self.loaded = true
      error = nil
    } failed: {
      error = $0.localizedDescription
    }
    if loaded && filtering && reset { await loadAll() }
  }

  func loadAll() async {
    while !Task.isCancelled {
      if loading {
        do { try await Task.sleep(for: .milliseconds(50)) } catch { return }
        continue
      }
      guard nextCursor != nil else { return }
      await load()
      if error != nil { return }
    }
  }

  func add(_ sources: [AttachmentSource]) async {
    guard !sources.isEmpty else { return }
    let running = uploading
    uploads += sources.map { Upload(source: $0) }
    if running { return }
    error = nil
    let generation = client.generation
    var added = 0
    var troubles: [String] = []
    while let index = uploads.firstIndex(where: { !$0.sending }) {
      uploads[index].sending = true
      let upload = uploads[index]
      do {
        let prepared = try await upload.source.prepare()
        guard generation == client.generation, client.hasSession else { throw CancellationError() }
        try await client.storeFile(prepared, scope: scope)
        added += 1
      } catch is CancellationError {
        uploads = []
        return
      } catch {
        troubles.append("Couldn’t add “\(upload.source.name)”: \(error.localizedDescription)")
      }
      uploads.removeAll { $0.id == upload.id }
    }
    if added > 0 { await load(reset: true) }
    if !troubles.isEmpty {
      error = ([added > 0 ? "Added \(added) of \(added + troubles.count)." : ""] + troubles)
        .filter { !$0.isEmpty }.joined(separator: " ")
    }
  }
}

struct NativeFilesView: View {
  @State private var model: WorkspaceFilesModel
  @State private var query = ""
  @State private var category = "All types"
  @State private var ownership = "All sources"
  @State private var importing = false
  @State private var importingFolder = false
  @State private var preview: WorkspaceFile?

  init(client: APIClient, scope: String? = nil) {
    _model = State(initialValue: WorkspaceFilesModel(client: client, scope: scope))
  }

  private var hasFilters: Bool {
    !query.isEmpty || category != "All types" || ownership != "All sources"
  }

  private var visible: [WorkspaceFile] {
    model.files.filter {
      $0.matches(query) && (category == "All types" || $0.facet == category)
        && (ownership == "All sources" || $0.source == ownership)
    }.sorted { $0.createdAt > $1.createdAt }
  }

  private var fileList: some View {
    QMList {
      Section {
        Picker("Type", selection: $category) {
          ForEach(["All types"] + WorkspaceFile.facets, id: \.self) { Text($0) }
        }
        Picker("Source", selection: $ownership) {
          ForEach(["All sources"] + WorkspaceFile.sources, id: \.self) { Text($0) }
        }
      }
      if let error = model.error { Text(error).foregroundStyle(.red) }
      if model.loading && !model.loaded && model.error == nil && !model.uploading {
        NativeCollectionLoading(label: "Loading files", symbol: "doc")
      }
      if model.uploading {
        Section("Adding") {
          ForEach(model.uploads) { upload in
            HStack(spacing: 14) {
              ProgressView().frame(width: 30)
              VStack(alignment: .leading, spacing: 6) {
                Text(upload.source.name).font(.body.weight(.medium)).lineLimit(2)
                Text(upload.sending ? "Adding…" : "Waiting…").font(.caption)
                  .foregroundStyle(.secondary)
              }
            }.listRowBackground(QMTheme.paper)
          }
        }
      }
      ForEach(WorkspaceFile.shelves(visible), id: \.0) { label, files in
        Section(label) {
          ForEach(files) { file in
            NativeLinkRow {
              preview = file
            } label: {
              WorkspaceFileRow(file: file)
            }.disabled(!file.openable).listRowBackground(QMTheme.paper)
          }
        }
      }
      if model.nextCursor != nil {
        if model.error == nil {
          ProgressView().frame(maxWidth: .infinity).task(id: model.files.count) {
            await model.load()
          }
        } else {
          Button("Load more files") { Task { await model.load() } }.disabled(model.loading)
        }
      }
      emptyState
    }
  }

  @ViewBuilder
  private var emptyState: some View {
    if visible.isEmpty && model.loaded && (!hasFilters || !model.loading) && model.error == nil
      && !model.uploading
    {
      ContentUnavailableView {
        Label(
          hasFilters ? "No files match these filters." : "Nothing here yet",
          systemImage: "doc.on.doc")
      } description: {
        if !hasFilters {
          Text(
            "Add files or folders. Folders arrive as a zip. Whatever QM makes for you lands here too."
          )
        }
      } actions: {
        if hasFilters {
          Button("Show all files") {
            query = ""
            category = "All types"
            ownership = "All sources"
          }
        } else {
          Button("Choose files") { importing = true }
        }
      }
    }
  }

  var body: some View {
    fileList
      .scrollContentBackground(.hidden).background(QMTheme.paper)
      .navigationTitle("Files").searchable(text: $query, prompt: "Find files")
      .modifier(
        NativeCollectionRefresh(
          active: model.loading && (model.loaded || model.error != nil) && !model.uploading,
          label: "Loading files")
      )
      .toolbar {
        Menu {
          Button("Choose files", systemImage: "doc") { importing = true }
          Button("Choose a folder", systemImage: "folder") { importingFolder = true }
          Button("Paste", systemImage: "doc.on.clipboard") {
            Task { await model.add(AttachmentSource.pastedImages(.general)) }
          }.disabled(!UIPasteboard.general.hasImages)
        } label: {
          Label("Add files", systemImage: "plus")
        }
      }
      .refreshable { await model.load(reset: true) }
      .task { await model.load(reset: true) }
      .task(id: query + "|" + category + "|" + ownership) {
        model.filtering = hasFilters
        if model.filtering {
          await model.loadAll()
        }
      }
      .fileImporter(
        isPresented: Binding(
          get: { importing || importingFolder },
          set: { if !$0 { (importing, importingFolder) = (false, false) } }),
        allowedContentTypes: importingFolder ? [.folder] : [.item],
        allowsMultipleSelection: true
      ) { result in
        switch result {
        case .success(let urls): Task { await model.add(urls.map(AttachmentSource.file)) }
        case .failure(let error): model.error = error.localizedDescription
        }
      }
      .sheet(item: $preview) { file in
        FilePreviewSheet(
          file: DeliveredFile(name: file.name, artifactId: file.id), client: model.client)
      }
  }
}

struct WorkspaceFileRow: View {
  let file: WorkspaceFile
  var body: some View {
    HStack(spacing: 14) {
      Image(systemName: file.icon).font(.title2).frame(width: 30)
      VStack(alignment: .leading, spacing: 6) {
        Text(file.name).font(.body.weight(.medium)).lineLimit(2)
        Text(
          "\(file.source) · \(ByteCountFormatter.string(fromByteCount: file.sizeBytes, countStyle: .file)) · \(file.when)"
        )
        .font(.caption).foregroundStyle(.secondary)
        if !file.openable { Text("Preview unavailable").font(.caption) }
      }
    }
  }
}

struct NativeFileLibrary: View {
  let client: APIClient
  @State private var scope = ""
  @State private var contexts: [WorkspaceContext] = []
  @State private var error: String?
  @State private var scopeLoads = 0
  var body: some View {
    NativeFilesView(client: client, scope: scope.isEmpty ? nil : scope).id(scope)
      .toolbar {
        ToolbarItem(placement: .topBarTrailing) {
          Menu {
            if scopeLoads > 0 { Text("Loading scopes") }
            Picker("Scope", selection: $scope) {
              Text("All accessible files").tag("")
              ForEach(contexts) { Text($0.title).tag($0.scopeId) }
            }
            if let error {
              Text(error)
              Button("Retry scopes") { Task { await load() } }
            }
          } label: {
            Label(
              contexts.first { $0.scopeId == scope }?.title ?? "All scopes",
              systemImage: "line.3.horizontal.decrease")
          }
          .accessibilityValue(scopeLoads > 0 ? "Loading scopes" : "")
        }
      }.task { await load() }
  }
  private func load() async {
    scopeLoads += 1
    defer { scopeLoads -= 1 }
    do {
      let result: WorkspaceContexts = try await client.fetch("api/contexts")
      contexts = result.contexts
      error = nil
    } catch { self.error = error.localizedDescription }
  }
}
