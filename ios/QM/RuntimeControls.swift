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

  static let effortLevels: KeyValuePairs = [
    "auto": "Default", "adaptive": "Auto", "default": "Provider default", "low": "Low",
    "medium": "Medium", "high": "High", "xhigh": "Extra high", "max": "Max",
    "ultracode": "Ultracode",
  ]

  static let gradedEfforts = Array(effortLevels.map(\.key).drop(while: { $0 != "low" }))

  static func effortLabel(_ level: String) -> String {
    effortLevels.first { $0.key == level }?.value ?? level
  }
}

struct RuntimeModelMetadata: Decodable {
  let id: String
  let label: String
  let provider: String?
  let brand: String?
  let reasoning: Bool?
  let effortLevels: [String]
  let defaultEffort: String?
  let ultrafastOf: String?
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

  func efforts(model: String) -> [String] {
    let advertised = modelCatalog[model]?.effortLevels ?? []
    return RuntimeSelection.effortLevels.map(\.key).filter {
      $0 == "auto" || advertised.contains($0)
    }
  }

  func defaultEffort(model: String) -> String {
    modelCatalog[model]?.defaultEffort ?? "auto"
  }

  func offeredEffort(_ effort: String, model: String) -> String {
    let offered = efforts(model: model)
    if offered.contains(effort) { return effort }
    let graded = RuntimeSelection.gradedEfforts
    let nearer = graded.firstIndex(of: effort).map {
      Array(graded[($0 + 1)...]) + graded[..<$0].reversed()
    }
    let fallback = defaultEffort(model: model)
    return nearer?.first { offered.contains($0) }
      ?? (offered.contains(fallback) ? fallback : offered.first ?? "auto")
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
                ForEach(
                  configuration.efforts(model: draft.model), id: \.self
                ) {
                  Text(RuntimeSelection.effortLabel($0)).tag($0)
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
      let loaded: RuntimeConfiguration = try await client.fetch(
        "api/runtime-config", query: [.init(name: "scopeId", value: scopeID)])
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
      let body: [String: Any] =
        inherit
        ? ["scopeId": scopeID, "inherit": true] : normalized.body(scopeID: scopeID)
      let _: RuntimeConfiguration = try await client.fetch(
        "api/runtime-config", body: body, method: "PUT")
      dismiss()
    } catch {
      self.error = "Model settings were not saved. \(error.localizedDescription)"
    }
  }
}
