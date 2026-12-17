import SwiftUI

extension View {
  func modelPicker(isPresented: Binding<Bool>, model: ChatModel) -> some View {
    sheet(isPresented: isPresented) {
      NavigationStack { ModelPicker(model: model) }
        .presentationDetents([.fraction(0.72)])
        .presentationDragIndicator(.visible)
        .presentationBackground(QMTheme.paper)
        .presentationContentInteraction(.scrolls)
    }
  }
}

@MainActor
struct ModelPicker: View {
  let model: ChatModel
  @Environment(\.dismiss) private var dismiss
  @State private var picks: ModelPicks

  init(model: ChatModel) {
    self.model = model
    _picks = State(initialValue: ModelPicks(client: model.client))
  }

  var body: some View {
    Group {
      if let configuration = model.runtimeConfiguration {
        if configuration.models.isEmpty {
          ContentUnavailableView(
            "No models available", systemImage: "cpu",
            description: Text("Connect a model account or ask your administrator."))
        } else {
          list(configuration)
        }
      } else {
        ProgressView("Loading models…").frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .background(QMTheme.paper)
    .navigationTitle("Model")
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      ToolbarItem(placement: .cancellationAction) {
        Button {
          dismiss()
        } label: {
          Image(systemName: "xmark")
        }
        .accessibilityLabel("Close")
      }
    }
    .task {
      if model.runtimeConfiguration == nil { await model.loadRuntime() }
    }
  }

  private func list(_ configuration: RuntimeConfiguration) -> some View {
    let current = selection(configuration)
    let shown = shownPicks(configuration)
    return QMList {
      Section {
        ForEach(shown, id: \.value) { pick in
          row(pick, configuration, active: pick.value == current.modelId)
            .swipeActions(edge: .leading) {
              let draft = pick.draft(configuration)
              if !configuration.isDefault(draft) {
                Button {
                  Task { await ScopeRuntimeStore.makeDefault(draft, for: model) }
                } label: {
                  Label("Make default", systemImage: "star")
                }
                .tint(QMTheme.ink.opacity(0.6))
              }
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
              if pick.value != current.modelId {
                Button {
                  remove(pick, configuration)
                } label: {
                  Image(uiImage: removeIcon).accessibilityLabel("Remove")
                }
                .tint(QMTheme.ink.opacity(0.07))
              }
            }
        }
        NavigationLink {
          ModelCatalog(
            configuration: configuration,
            saved: Set(shown.map { configuration.presetModel($0.value) })
          ) { id in
            add(id, configuration)
          }
        } label: {
          HStack(spacing: 12) {
            Image(systemName: "plus").font(.system(size: 14, weight: .semibold))
              .frame(width: 28, height: 28)
              .background(QMTheme.ink.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
              .accessibilityHidden(true)
            Text("Add a model")
          }
        }
      } header: {
        Text("Presets")
      } footer: {
        if let caption = caption(configuration) { Text(caption) }
      }
      Section {
        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text("Workspace default")
            Text(ModelBrand.label(configuration.effective.modelId, configuration))
              .font(.footnote).foregroundStyle(.secondary)
          }
          Spacer()
          if model.runtimeSelection == nil {
            Text("In use").font(.subheadline).foregroundStyle(.secondary)
          } else {
            Button("Use") { model.selectRuntime(nil) }.font(.subheadline.weight(.medium))
          }
        }
      }
    }
  }

  private var removeIcon: UIImage {
    let symbol = UIImage(
      systemName: "xmark", withConfiguration: UIImage.SymbolConfiguration(weight: .semibold))
    return symbol?.withTintColor(UIColor(QMTheme.ink), renderingMode: .alwaysOriginal) ?? UIImage()
  }

  @ViewBuilder
  private func row(_ pick: ModelPick, _ configuration: RuntimeConfiguration, active: Bool)
    -> some View
  {
    let name = ModelBrand.presetLabel(pick.value, configuration)
    let label = HStack(spacing: 12) {
      ModelLogo(provider: ModelBrand.provider(pick.value, configuration))
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          Text(name).lineLimit(1)
          if pick.value == configuration.effective.modelId {
            Text("my default").font(.caption2).foregroundStyle(.secondary)
              .padding(.horizontal, 5)
              .background(QMTheme.ink.opacity(0.08), in: Capsule())
          }
        }
        details(pick, configuration)
      }
      Spacer(minLength: 8)
      if active {
        Image(systemName: "checkmark").font(.body.weight(.semibold))
          .accessibilityLabel("Selected")
      }
    }
    if active {
      NavigationLink {
        ModelEffortView(model: model, configuration: configuration) { draft in
          update(draft, configuration)
        }
      } label: {
        label
      }
    } else {
      Button {
        choose(pick, configuration)
      } label: {
        label.contentShape(Rectangle())
      }
    }
  }

  private func details(_ pick: ModelPick, _ configuration: RuntimeConfiguration) -> some View {
    HStack(spacing: 6) {
      RuntimeSelection.effortText(
        pick.effort, label: configuration.effortLabel(pick.effort, model: pick.value))
      if configuration.isUltrafast(pick.value) { UltrafastBadge() }
      if pick.fast { Image(systemName: "bolt.fill").accessibilityLabel("Fast") }
    }
    .font(.footnote).foregroundStyle(.secondary)
  }

  private func caption(_ configuration: RuntimeConfiguration) -> String? {
    if let reason = configuration.unavailableReason { return reason }
    let current = selection(configuration)
    guard !configuration.models.contains(current.modelId) else { return nil }
    return "\(current.modelId) is no longer available. Pick another model."
  }

  private func selection(_ configuration: RuntimeConfiguration) -> RuntimeSelection {
    model.effectiveRuntime ?? configuration.effective
  }

  private func activePick(_ configuration: RuntimeConfiguration) -> ModelPick {
    let draft = RuntimeDraft(selection(configuration), configuration)
    return ModelPick(value: draft.model, effort: draft.effort, fast: draft.fast)
  }

  private func shownPicks(_ configuration: RuntimeConfiguration) -> [ModelPick] {
    let active = activePick(configuration)
    let preset = { (pick: ModelPick) in configuration.presetModel(pick.value) }
    var shown: [ModelPick] = []
    let listed = { (pick: ModelPick) in shown.contains { preset($0) == preset(pick) } }
    for pick in picks.entries where configuration.models.contains(pick.value) && !listed(pick) {
      shown.append(preset(pick) == preset(active) ? active : pick)
    }
    if configuration.models.contains(active.value), !listed(active) { shown.append(active) }
    return shown
  }

  func remove(_ pick: ModelPick, _ configuration: RuntimeConfiguration) {
    picks.save(shownPicks(configuration).filter { $0.value != pick.value })
  }

  func choose(_ pick: ModelPick, _ configuration: RuntimeConfiguration) {
    picks.save(shownPicks(configuration))
    model.selectRuntime(pick.draft(configuration).selection)
  }

  private func add(_ id: String, _ configuration: RuntimeConfiguration) {
    let pick = ModelPick(value: id, effort: configuration.defaultEffort(model: id), fast: false)
    var next = shownPicks(configuration)
    if !next.contains(where: { $0.value == id }) { next.append(pick) }
    picks.save(next)
    choose(next.first(where: { $0.value == id }) ?? pick, configuration)
  }

  func update(_ draft: RuntimeDraft, _ configuration: RuntimeConfiguration) {
    var next = draft
    next.normalize(using: configuration)
    model.selectRuntime(next.selection)
    picks.save(shownPicks(configuration))
  }
}

struct ModelCatalog: View {
  let configuration: RuntimeConfiguration
  let saved: Set<String>
  let onAdd: (String) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var query = ""
  @State private var expanded: Set<String> = []
  private static let preview = 4

  private var groups: [(name: String, ids: [String], latest: Int)] {
    let models = configuration.models
    let matches = models.filter { id in
      let preset = configuration.presetModel(id)
      return !saved.contains(preset) && (preset == id || !models.contains(preset))
        && (query.isEmpty
          || ModelBrand.label(id, configuration).localizedCaseInsensitiveContains(query))
    }
    let grouped = Dictionary(grouping: matches) {
      ModelBrand.groupName(ModelBrand.provider($0, configuration))
    }
    let rank = { (ids: [String]) in ModelBrand.order(ModelBrand.provider(ids[0], configuration)) }
    return grouped.map { name, ids in
      let ordered = ModelBrand.newestFirst(ids, configuration)
      return (name: name, ids: ordered.ids, latest: ordered.latest)
    }
    .sorted { (rank($0.ids), $0.name) < (rank($1.ids), $1.name) }
  }

  var body: some View {
    QMList {
      ForEach(groups, id: \.name) { group in
        let open = !query.isEmpty || expanded.contains(group.name)
        let shown = open ? group.ids : Array(group.ids.prefix(min(group.latest, Self.preview)))
        Section(group.name) {
          ForEach(shown, id: \.self) { id in
            Button {
              onAdd(id)
              dismiss()
            } label: {
              HStack(spacing: 12) {
                ModelLogo(provider: ModelBrand.provider(id, configuration))
                VStack(alignment: .leading, spacing: 2) {
                  Text(ModelBrand.label(id, configuration)).lineLimit(1)
                  if configuration.isUltrafast(id) {
                    Text("Ultrafast · \(configuration.ultrafastCost(id))")
                      .font(.footnote).foregroundStyle(.secondary)
                  }
                }
                Spacer(minLength: 8)
                Text("Add").font(.subheadline.weight(.medium))
              }
              .contentShape(Rectangle())
            }
          }
          if shown.count < group.ids.count {
            Button("\(group.ids.count - shown.count) more") { expanded.insert(group.name) }
              .foregroundStyle(.secondary)
              .accessibilityLabel("Show \(group.ids.count - shown.count) more \(group.name) models")
          }
        }
      }
    }
    .overlay { if groups.isEmpty { ContentUnavailableView.search(text: query) } }
    .searchable(
      text: $query, placement: .navigationBarDrawer(displayMode: .always),
      prompt: "Search models"
    )
    .navigationTitle("Add a model")
    .navigationBarTitleDisplayMode(.inline)
  }
}

struct UltrafastBadge: View {
  var body: some View {
    HStack(spacing: 3) {
      Image(systemName: "bolt.fill").imageScale(.small)
      Text("Ultrafast")
    }
    .foregroundStyle(QMTheme.ultrafast)
  }
}

struct RuntimeNotice: View {
  let model: ChatModel
  let choose: () -> Void

  var body: some View {
    if let error = model.runtimeError {
      notice(error) { Button("Retry") { Task { await model.loadRuntime() } } }
    } else if let configuration = model.runtimeConfiguration {
      if model.runtimeUnavailable {
        notice(
          configuration.unavailableReason
            ?? "Selected model is unavailable. Choose a replacement to continue."
        ) { Button("Choose model", action: choose) }
      } else if configuration.upgradeAvailable {
        notice(
          "The org now recommends \(ModelBrand.label(configuration.orgDefault.modelId, configuration))."
        ) {
          Button("Upgrade") {
            Task {
              await ScopeRuntimeStore.save(
                ["modelId": configuration.orgDefault.modelId], for: model)
            }
          }
          Button("Keep mine") {
            Task {
              await ScopeRuntimeStore.save(["keep": true], for: model, keepingSelection: true)
            }
          }
          Button("Inherit future defaults") {
            Task { await ScopeRuntimeStore.save(["inherit": true], for: model) }
          }
        }
      }
    }
  }

  private func notice<Actions: View>(_ message: String, @ViewBuilder actions: () -> Actions)
    -> some View
  {
    let buttons = actions()
    return VStack(alignment: .leading, spacing: 4) {
      Text(message).font(.footnote).foregroundStyle(.secondary)
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 16) { buttons }
        VStack(alignment: .leading, spacing: 4) { buttons }
      }
      .font(.footnote.weight(.medium))
      .buttonStyle(.borderless)
    }
    .padding(.horizontal, 8).padding(.top, 6)
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}
