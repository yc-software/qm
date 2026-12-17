import SwiftUI

struct NativeBot: Decodable, Identifiable {
  struct Icon: Decodable {
    let kind: String
    let value: String?
    let url: String?
    let name: String?
  }
  struct Cron: Decodable, Identifiable {
    let id: String
    let title: String?
    let action: String?
    let message: String?
    var label: String {
      [title, action, message].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
        .first { !$0.isEmpty } ?? "Scheduled task"
    }
  }
  struct Skill: Decodable, Identifiable {
    let id: String
    let name: String
    let description: String
  }
  let id: String
  let name: String
  let description: String
  let instructions: String
  let icon: Icon?
  let role: String
  let crons: [Cron]?
  let skills: [Skill]?
  var canEdit: Bool { role == "owner" || role == "write" }
  var roleLabel: String { ["owner": "Owner", "write": "Can edit"][role] ?? "Can chat" }
}
struct NativeBotList: Decodable { let personas: [NativeBot] }
struct NativeBotResult: Decodable { let persona: NativeBot }
struct NativeCustomEmoji: Decodable { let emoji: [String: String]? }

@MainActor @Observable
final class BotsModel {
  let client: APIClient
  let user: String
  let personalScope: String
  var bots: [NativeBot] = []
  var customEmoji: [String: String] = [:]
  var loaded = false
  var busy = false
  var error: String?
  private let loader = LoadGuard()
  var loading: Bool { loader.loading }
  init(client: APIClient, user: String, personalScope: String) {
    self.client = client
    self.user = user
    self.personalScope = personalScope
  }
  func load() async {
    await loader.run {
      let list: NativeBotList = try await client.fetch("api/personas")
      let catalog: NativeCustomEmoji? =
        if list.personas.contains(where: { $0.icon?.kind == "custom" }) {
          try await client.fetch("api/custom-emoji")
        } else {
          nil
        }
      return (list, catalog)
    } apply: { result, catalog in
      customEmoji = catalog?.emoji ?? customEmoji
      bots = result.personas.sorted {
        $0.name.localizedStandardCompare($1.name) == .orderedAscending
      }
      loaded = true
      error = nil
    } failed: {
      error = $0.localizedDescription
    }
  }
  func iconURL(_ icon: NativeBot.Icon?) -> URL? {
    let link = icon?.kind == "custom" ? icon?.name.flatMap { customEmoji[$0] } : icon?.url
    return link.flatMap { URL(string: $0, relativeTo: client.baseURL) }
  }
  func detail(_ id: String) async throws -> NativeBot {
    let result: NativeBotResult = try await client.fetch("api/personas/\(id.apiComponent)")
    return result.persona
  }
  func save(_ bot: NativeBot, description: String, instructions: String) async -> Bool {
    let saved: MutationReceipt? = await perform {
      try await client.fetch(
        "api/personas/\(bot.id.apiComponent)",
        body: ["description": description, "instructions": instructions], method: "PATCH")
    }
    guard saved != nil else { return false }
    await load()
    return true
  }
  func startChat(with bot: NativeBot) async -> Conversation? {
    await perform {
      let created: ConversationUpdate = try await client.fetch(
        "api/sessions", body: ["scopeId": personalScope])
      let _: MutationReceipt = try await client.fetch(
        "api/sessions/\(created.session.id.apiComponent)/persona", body: ["personaId": bot.id],
        method: "PUT")
      return created.session
    }
  }
  private func perform<Value>(_ work: () async throws -> Value) async -> Value? {
    guard !busy else { return nil }
    busy = true
    defer { busy = false }
    do {
      let value = try await work()
      error = nil
      return value
    } catch {
      self.error = error.localizedDescription
      return nil
    }
  }
}

struct NativeBotIcon: View {
  let icon: NativeBot.Icon?
  let url: URL?
  var size: CGFloat = 32
  var body: some View {
    Group {
      if icon?.kind == "emoji", let value = icon?.value {
        Text(value).font(.system(size: size * 0.7))
      } else if let url {
        AsyncImage(url: url) { image in
          image.resizable().scaledToFill()
        } placeholder: {
          fallback
        }
      } else {
        fallback
      }
    }
    .frame(width: size, height: size)
    .clipShape(RoundedRectangle(cornerRadius: size / 4, style: .continuous))
    .accessibilityHidden(true)
  }
  private var fallback: some View {
    Image(systemName: "person.crop.square").font(.system(size: size * 0.6))
      .foregroundStyle(.secondary)
  }
}

struct NativeBotsView: View {
  @State private var model: BotsModel
  @State private var query = ""
  init(client: APIClient, user: String, personalScope: String) {
    _model = State(
      initialValue: BotsModel(client: client, user: user, personalScope: personalScope))
  }
  private var bots: [NativeBot] {
    model.bots.filter {
      query.isEmpty || $0.name.localizedCaseInsensitiveContains(query)
        || $0.description.localizedCaseInsensitiveContains(query)
    }
  }
  var body: some View {
    QMList {
      QMPageHeading(title: "Bots", subtitle: "Reusable roles you can chat with.")
      if let error = model.error {
        Text(error).foregroundStyle(.red)
        Button("Retry loading") { Task { await model.load() } }.disabled(model.loading)
      }
      ForEach(bots) { bot in
        NavigationLink {
          NativeBotDetail(model: model, original: bot)
        } label: {
          HStack(spacing: 14) {
            NativeBotIcon(icon: bot.icon, url: model.iconURL(bot.icon))
            VStack(alignment: .leading, spacing: 6) {
              Text(bot.name).font(.headline)
              if !bot.description.isEmpty {
                Text(bot.description).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
              }
              Text(bot.roleLabel).font(.caption).foregroundStyle(.secondary)
            }
          }.padding(.vertical, 6)
        }
      }
      if model.loading && !model.loaded && model.error == nil {
        NativeCollectionLoading(label: "Loading bots", symbol: "person.crop.square")
      } else if bots.isEmpty && model.loaded && model.error == nil {
        if !query.isEmpty {
          ContentUnavailableView.search(text: query)
        } else {
          ContentUnavailableView(
            "No bots yet", systemImage: "person.crop.square",
            description: Text("Bots shared with you will appear here."))
        }
      }
    }
    .navigationTitle("Bots").navigationBarTitleDisplayMode(.inline).searchable(text: $query)
    .modifier(
      NativeCollectionRefresh(
        active: model.loading && (model.loaded || model.error != nil), label: "Refreshing bots")
    )
    .task { await model.load() }.refreshable { await model.load() }
  }
}

struct NativeBotDetail: View {
  @Bindable var model: BotsModel
  let original: NativeBot
  @State private var detail: NativeBot?
  @State private var loader = LoadGuard()
  @State private var error: String?
  @State private var editing = false
  @State private var chat: Conversation?
  private var bot: NativeBot { detail ?? model.bots.first { $0.id == original.id } ?? original }
  var body: some View {
    QMList {
      VStack(spacing: 10) {
        NativeBotIcon(icon: bot.icon, url: model.iconURL(bot.icon), size: 72)
        Text(bot.name).font(.title2.bold())
        if !bot.description.isEmpty {
          Text(bot.description).foregroundStyle(.secondary).multilineTextAlignment(.center)
        }
        Text(bot.roleLabel).font(.caption).foregroundStyle(.secondary)
      }
      .frame(maxWidth: .infinity).padding(.vertical, 12)
      .listRowBackground(Color.clear).listRowSeparator(.hidden)
      Section {
        Button {
          Task { chat = await model.startChat(with: bot) }
        } label: {
          NativeActionLabel(
            title: "Chat with \(bot.name)", busyTitle: "Starting chat…", busy: model.busy)
        }.disabled(model.busy)
        if bot.canEdit {
          Button("Edit description and instructions", systemImage: "pencil") { editing = true }
            .disabled(model.busy)
        }
      }
      if let message = model.error ?? error {
        Text(message).foregroundStyle(.red)
        Button("Try again") { Task { await load() } }
      }
      Section("Instructions") {
        if bot.instructions.isEmpty {
          Text("No instructions yet.").foregroundStyle(.secondary)
        } else {
          Text(bot.instructions).textSelection(.enabled)
        }
      }
      if let skills = bot.skills, !skills.isEmpty {
        Section("Skills") {
          ForEach(skills) { skill in
            VStack(alignment: .leading, spacing: 4) {
              Text("/\(skill.name)").font(.headline)
              Text(skill.description).font(.subheadline).foregroundStyle(.secondary).lineLimit(3)
            }
          }
        }
      }
      if let crons = bot.crons, !crons.isEmpty {
        Section("Scheduled work") { ForEach(crons) { Label($0.label, systemImage: "clock") } }
      }
    }
    .navigationTitle(bot.name).navigationBarTitleDisplayMode(.inline)
    .modifier(NativeCollectionRefresh(active: loader.loading, label: "Refreshing bot"))
    .task { await load() }.refreshable { await load() }
    .sheet(isPresented: $editing, onDismiss: { Task { await load() } }) {
      NativeBotEditor(model: model, bot: bot)
    }
    .navigationDestination(item: $chat) { conversation in
      ChatView(
        model: ChatModel(
          conversation: conversation, client: model.client, user: model.user, knownSession: true))
    }
  }
  private func load() async {
    await loader.run {
      try await model.detail(original.id)
    } apply: { result in
      detail = result
      error = nil
    } failed: {
      error = $0.localizedDescription
    }
  }
}

struct NativeBotEditor: View {
  @Bindable var model: BotsModel
  let bot: NativeBot
  @Environment(\.dismiss) private var dismiss
  @State private var description: String
  @State private var instructions: String
  @State private var discard = false
  init(model: BotsModel, bot: NativeBot) {
    self.model = model
    self.bot = bot
    _description = State(initialValue: bot.description)
    _instructions = State(initialValue: bot.instructions)
  }
  private var dirty: Bool { description != bot.description || instructions != bot.instructions }
  var body: some View {
    NavigationStack {
      QMForm {
        Section("Description") {
          TextField("What this bot is for", text: $description, axis: .vertical)
        }
        Section("Instructions") { TextEditor(text: $instructions).frame(minHeight: 250) }
        if let error = model.error { Text(error).foregroundStyle(.red) }
      }
      .disabled(model.busy).navigationTitle("Edit \(bot.name)")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { if dirty { discard = true } else { dismiss() } }.disabled(model.busy)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button {
            Task {
              if await model.save(bot, description: description, instructions: instructions) {
                dismiss()
              }
            }
          } label: {
            NativeActionLabel(
              title: "Save", busyTitle: "Saving…", busy: model.busy, compact: true)
          }.disabled(model.busy || !dirty)
        }
      }
      .interactiveDismissDisabled(model.busy || dirty)
      .confirmationDialog("Discard your edits?", isPresented: $discard) {
        Button("Discard", role: .destructive) { dismiss() }
      }
    }
  }
}
