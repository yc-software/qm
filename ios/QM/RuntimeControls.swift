import SwiftUI

struct RuntimeSelection: Codable, Equatable {
  let modelId: String
  let effortLevel: String?
  let fastMode: Bool?

  var turnOptions: [String: Any] {
    var options: [String: Any] = ["model": modelId]
    if let effortLevel { options["thinkingLevel"] = effortLevel }
    if let fastMode { options["fastMode"] = fastMode }
    return options
  }
}

struct EffortOption: Decodable, Hashable {
  let value: String
  let label: String
}

extension RuntimeSelection {
  private static let peaks: Set<String> = ["xhigh", "max", "ultracode"]
  private static let rainbow = LinearGradient(
    colors: zip(
      [
        "#cf361f", "#af5614", "#8a6b07", "#607825", "#317e43", "#347a78", "#2b769f", "#5465d4",
        "#a72aec",
      ],
      [
        "#e45d49", "#e8843a", "#f6cc46", "#abcc59", "#5cc074", "#55b7b5", "#5ba9d3", "#7b88de",
        "#c46bf5",
      ]
    ).map { light, dark in
      Color(
        uiColor: UIColor { traits in
          NativeThemePalette.RGB.hex(traits.userInterfaceStyle == .dark ? dark : light)?.uiColor
            ?? .clear
        })
    },
    startPoint: .leading, endPoint: .trailing)

  static func effortText(_ level: String, label: String) -> Text {
    let text = Text(label)
    return peaks.contains(level) ? text.foregroundStyle(rainbow) : text
  }
}

struct RuntimeModelMetadata: Decodable {
  let id: String
  let label: String
  let provider: String?
  let brand: String?
  let reasoning: Bool?
  let efforts: [EffortOption]?
  let nearestEffort: [String: String]?
  let defaultEffort: String?
  let ultrafastOf: String?
  let ultrafastCost: String?
  let releaseOrder: Int?
  let latest: Bool?
}

struct RuntimeConfiguration: Decodable {
  let scopeId: String
  let models: [String]
  let modelCatalog: [String: RuntimeModelMetadata]
  let orgDefault: RuntimeSelection
  let scopeOverride: RuntimeSelection?
  let effective: RuntimeSelection
  let unavailableReason: String?
  let upgradeAvailable: Bool
  let fastModeModelIds: [String]

  func efforts(model: String) -> [EffortOption] {
    modelCatalog[model]?.efforts ?? []
  }

  func effortLabel(_ effort: String, model: String) -> String {
    efforts(model: model).first { $0.value == effort }?.label ?? effort
  }

  func defaultEffort(model: String) -> String {
    modelCatalog[model]?.defaultEffort ?? "auto"
  }

  func offeredEffort(_ effort: String, model: String) -> String {
    modelCatalog[model]?.nearestEffort?[effort] ?? defaultEffort(model: model)
  }

  func supportsFastMode(model: String) -> Bool {
    fastModeModelIds.contains(model)
  }

  func presetModel(_ model: String) -> String {
    modelCatalog[model]?.ultrafastOf ?? model
  }

  func isUltrafast(_ model: String) -> Bool {
    modelCatalog[model]?.ultrafastOf != nil
  }

  func ultrafastCost(_ model: String) -> String {
    modelCatalog[model]?.ultrafastCost ?? ""
  }

  func ultrafastChoice(_ model: String) -> String? {
    let base = modelCatalog[model]?.ultrafastOf
    return models.first { id in
      base.map { id == $0 } ?? (modelCatalog[id]?.ultrafastOf == model)
    }
  }

  func isDefault(_ draft: RuntimeDraft) -> Bool {
    RuntimeDraft(effective, self) == draft
  }
}

struct RuntimeDraft: Equatable {
  var model: String
  var effort: String
  var fast: Bool

  init(_ selection: RuntimeSelection, _ configuration: RuntimeConfiguration) {
    model = selection.modelId
    effort = selection.effortLevel ?? configuration.defaultEffort(model: model)
    fast = selection.fastMode == true
    normalize(using: configuration)
  }

  mutating func normalize(using configuration: RuntimeConfiguration) {
    effort = configuration.offeredEffort(effort, model: model)
    if !configuration.supportsFastMode(model: model) { fast = false }
  }

  mutating func toggleFast(using configuration: RuntimeConfiguration) {
    model = configuration.presetModel(model)
    fast.toggle()
    normalize(using: configuration)
  }

  var selection: RuntimeSelection {
    RuntimeSelection(modelId: model, effortLevel: effort, fastMode: fast)
  }

  func body(scopeID: String) -> [String: Any] {
    ["scopeId": scopeID, "modelId": model, "effortLevel": effort, "fastMode": fast]
  }
}

@MainActor
enum ScopeRuntimeStore {
  static func load(_ scopeID: String, client: APIClient) async throws -> RuntimeConfiguration {
    try await client.fetch("api/runtime-config", query: [.init(name: "scopeId", value: scopeID)])
  }

  static func save(_ change: [String: Any], scopeID: String, client: APIClient) async throws
    -> RuntimeConfiguration
  {
    try await client.fetch(
      "api/runtime-config", body: change.merging(["scopeId": scopeID]) { $1 }, method: "PUT")
  }

  static func save(_ change: [String: Any], for chat: ChatModel, keepingSelection: Bool = false)
    async
  {
    do {
      chat.runtimeConfiguration = try await save(
        change, scopeID: chat.conversation.scopeId, client: chat.client)
      if !keepingSelection { chat.selectRuntime(nil) }
    } catch {
      chat.error = "Could not update the default. \(error.localizedDescription)"
    }
  }

  static func makeDefault(_ draft: RuntimeDraft, for chat: ChatModel) async {
    await save(draft.body(scopeID: chat.conversation.scopeId), for: chat, keepingSelection: true)
  }
}

extension ChatModel {
  var effectiveRuntime: RuntimeSelection? { runtimeSelection ?? runtimeConfiguration?.effective }

  var runtimeLabel: String {
    guard let selection = effectiveRuntime else {
      return "Model"
    }
    guard let runtimeConfiguration else { return selection.modelId }
    return ModelBrand.presetLabel(selection.modelId, runtimeConfiguration)
  }

  var runtimeDraft: RuntimeDraft? {
    guard let configuration = runtimeConfiguration, let selection = effectiveRuntime else {
      return nil
    }
    return RuntimeDraft(selection, configuration)
  }

  var runtimeDetail: String? {
    guard let draft = runtimeDraft, let configuration = runtimeConfiguration else { return nil }
    var parts = [configuration.effortLabel(draft.effort, model: draft.model)]
    if configuration.isUltrafast(draft.model) { parts.append("Ultrafast") }
    if draft.fast { parts.append("Fast") }
    return parts.joined(separator: " · ")
  }

  var runtimeUnavailable: Bool {
    guard let configuration = runtimeConfiguration, let selection = effectiveRuntime else {
      return false
    }
    return !configuration.models.contains(selection.modelId)
  }

  func loadRuntime() async {
    runtimeError = nil
    do {
      let configuration = try await ScopeRuntimeStore.load(conversation.scopeId, client: client)
      guard !Task.isCancelled else { return }
      runtimeConfiguration = configuration
    } catch {
      Log.background.failure("Loading runtime settings", error)
      runtimeError = "Could not load runtime settings. \(error.localizedDescription)"
    }
  }

  func selectRuntime(_ selection: RuntimeSelection?) {
    runtimeSelection = selection
    saveDraft()
  }
}

@MainActor
struct RuntimeControlsView: View {
  let client: APIClient
  let scopeID: String
  @Environment(\.dismiss) private var dismiss
  @State private var configuration: RuntimeConfiguration?
  @State private var draft: RuntimeDraft?
  @State private var busy = false
  @State private var error: String?

  var body: some View {
    QMForm {
      if let configuration, let draft {
        Section("Model") {
          Text(
            "Sets the model default for this space. Existing running tasks keep their current model."
          )
          .font(.footnote).foregroundStyle(.secondary)
          if let reason = configuration.unavailableReason {
            Label(reason, systemImage: "exclamationmark.triangle").foregroundStyle(QMTheme.warning)
          }
          if configuration.models.isEmpty {
            Text("No models are available. Connect a model account or ask your administrator.")
          } else {
            Picker("Model", selection: modelBinding) {
              if !configuration.models.contains(draft.model) {
                Text("\(draft.model) (unavailable)").tag(draft.model)
              }
              ForEach(configuration.models, id: \.self) { id in
                Text(ModelBrand.label(id, configuration)).tag(id)
              }
            }
            if configuration.efforts(model: draft.model).count > 1 {
              Picker("Reasoning effort", selection: effortBinding) {
                ForEach(configuration.efforts(model: draft.model), id: \.value) {
                  Text($0.label).tag($0.value)
                }
              }
            }
            if configuration.supportsFastMode(model: draft.model) {
              Toggle("Fast mode", isOn: fastBinding)
            }
          }
        }
        Section {
          LabeledContent(
            "Organization default",
            value: ModelBrand.label(configuration.orgDefault.modelId, configuration))
          if configuration.scopeOverride != nil {
            Button("Use organization default") { Task { await save(inherit: true) } }
          } else {
            Text("Following the organization default").foregroundStyle(.secondary)
          }
        }
      } else if busy {
        VStack(alignment: .leading, spacing: 22) {
          Text("Loading models…").font(.subheadline).foregroundStyle(.secondary)
          ForEach(0..<3) { row in
            VStack(alignment: .leading, spacing: 10) {
              NativeSkeletonLine(fraction: 0.45, height: 14)
              NativeSkeletonLine(fraction: 0.8)
            }
            .modifier(NativeLoadingPulse(phaseOffset: Double(row) * 0.18))
          }
        }
        .padding(.vertical, 8)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Loading models")
      }
      if let error {
        Section {
          Text(error).foregroundStyle(.red)
          if configuration == nil { Button("Try again") { Task { await load() } } }
        }
      }
    }
    .disabled(busy)
    .scrollContentBackground(.hidden)
    .background(QMTheme.paper)
    .navigationTitle("Model settings")
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .confirmationAction) {
        Button {
          Task { await save(inherit: false) }
        } label: {
          NativeActionLabel(
            title: "Save", busyTitle: "Saving…", busy: busy && configuration != nil, compact: true)
        }.disabled(busy || !canSave)
      }
    }
    .interactiveDismissDisabled(busy)
    .task(id: scopeID) { await load() }
  }

  private var canSave: Bool {
    guard let draft, let configuration else { return false }
    return configuration.models.contains(draft.model)
  }

  private var modelBinding: Binding<String> {
    Binding(
      get: { draft?.model ?? "" },
      set: { value in
        guard let configuration, var next = draft else { return }
        next.model = value
        next.normalize(using: configuration)
        draft = next
      })
  }

  private var effortBinding: Binding<String> {
    Binding(get: { draft?.effort ?? "auto" }, set: { draft?.effort = $0 })
  }

  private var fastBinding: Binding<Bool> {
    Binding(get: { draft?.fast ?? false }, set: { draft?.fast = $0 })
  }

  private func load() async {
    guard !busy else { return }
    busy = true
    error = nil
    defer { busy = false }
    do {
      let loaded = try await ScopeRuntimeStore.load(scopeID, client: client)
      configuration = loaded
      draft = RuntimeDraft(loaded.effective, loaded)
    } catch {
      self.error = "Could not load model settings. \(error.localizedDescription)"
    }
  }

  private func save(inherit: Bool) async {
    guard !busy, let draft, let configuration, inherit || canSave else { return }
    busy = true
    error = nil
    defer { busy = false }
    do {
      var normalized = draft
      normalized.normalize(using: configuration)
      let change: [String: Any] = inherit ? ["inherit": true] : normalized.body(scopeID: scopeID)
      _ = try await ScopeRuntimeStore.save(change, scopeID: scopeID, client: client)
      dismiss()
    } catch {
      self.error = "Model settings were not saved. \(error.localizedDescription)"
    }
  }
}
