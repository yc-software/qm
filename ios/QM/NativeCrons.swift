import SwiftUI

struct NativeCron: Decodable, Identifiable {
  struct Schedule: Decodable, Equatable {
    let everyMs: Double?
    let firstFireAt: Double?
    let cron: String?
    let timezone: String?
  }
  struct Destination: Decodable {
    let type: String
    let target: String
    let audienceScopeId: String?
  }
  struct FireNote: Decodable {
    let text: String
    let by: String?
  }
  let id: String
  let ownerScopeId: String
  let owner: String
  let title: String?
  let action: String?
  let loopId: String?
  let message: String?
  let schedule: Schedule
  let destination: Destination?
  let enabled: Bool
  let archived: Bool?
  let lastFiredAt: Double?
  let nextFireAt: Double?
  let createdAt: Double?
  let scopeName: String?
  let permission: String?
  let lastFireNote: FireNote?
  let sharedFrom: String?
  let forkedAt: Double?
  var label: String {
    [title, action, message].lazy.compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
      .first { !$0.isEmpty } ?? "Scheduled task"
  }
  var task: String { message ?? action ?? "" }
  var canEditTask: Bool { message == nil }
  var awaitsAcceptance: Bool { sharedFrom != nil && forkedAt == nil && !enabled }

  func matches(_ query: String) -> Bool {
    query.isEmpty
      || "\(label) \(task) \(scopeName ?? "")".localizedCaseInsensitiveContains(query)
  }

  func destinationLabel(mine: Bool) -> String {
    guard let destination else { return mine ? "This chat" : "Its owner’s chat" }
    switch destination.type {
    case "web": return mine ? "Your chat" : "A chat"
    case "principal": return "A direct message"
    case "slack": return destination.target.hasPrefix("D") ? "A Slack DM" : "A Slack channel"
    case "group": return "A group DM"
    default: return "Somewhere else"
    }
  }

  func editPatch(title: String, task: String, calendar: (cron: String, timezone: String)?)
    -> [String: Any]
  {
    var patch: [String: Any] = [:]
    if title != (self.title ?? "") { patch["title"] = title }
    if canEditTask && task != self.task { patch["task"] = task }
    if let calendar,
      calendar.cron != schedule.cron || calendar.timezone != schedule.calendarTimezone
    {
      patch["schedule"] = ["cron": calendar.cron, "timezone": calendar.timezone]
    }
    return patch
  }
}

struct NativeCronList: Decodable {
  let crons: [NativeCron]
  let visible: [NativeCron]?
}
struct NativeCronRun: Decodable, Identifiable {
  let fireKey: String
  let firedAt: Double
  let status: String?
  let note: String?
  let reply: String?
  let sessionId: String?
  var id: String { fireKey }
  var tone: Color {
    switch status {
    case "failed", "refused": .red
    case "running": .orange
    case "completed", nil: .green
    default: .secondary
    }
  }
}
struct NativeCronRuns: Decodable { let runs: [NativeCronRun] }
struct MutationReceipt: Decodable {}

@MainActor @Observable
final class CronsModel {
  let client: APIClient
  var owned: [NativeCron] = []
  var shared: [NativeCron] = []
  var loaded = false
  var busy = false
  var error: String?
  private let loader = LoadGuard()
  var loading: Bool { loader.loading }
  init(client: APIClient) { self.client = client }

  func load(afterMutation: Bool = false) async {
    guard !busy || afterMutation else { return }
    await loader.run {
      try await client.fetch("api/crons") as NativeCronList
    } apply: { result in
      owned = result.crons
      shared = result.visible ?? []
      loaded = true
      error = nil
    } failed: {
      error = $0.localizedDescription
    }
  }

  func mutate(
    _ cron: NativeCron, action: String? = nil, patch: [String: Any]? = nil, deleting: Bool = false
  ) async -> Bool {
    guard !busy else { return false }
    busy = true
    loader.cancel()
    defer { busy = false }
    do {
      let _: MutationReceipt = try await client.fetch(
        "api/crons/\(cron.id.apiComponent)" + (action.map { "/\($0)" } ?? ""),
        body: patch ?? [:], method: deleting ? "DELETE" : patch != nil ? "PATCH" : "POST")
      await load(afterMutation: true)
      return true
    } catch {
      self.error = error.localizedDescription
      return false
    }
  }
}

struct NativeCronsView: View {
  let user: String
  @State private var model: CronsModel
  @State private var tab = "Yours"
  @State private var query = ""
  @State private var creating = false
  @State private var showDisabled = false
  let scope: String?
  init(client: APIClient, user: String, scope: String? = nil) {
    self.user = user
    self.scope = scope
    _model = State(initialValue: CronsModel(client: client))
  }
  private func sorted(_ crons: [NativeCron]) -> [NativeCron] {
    crons.filter { (scope == nil || $0.ownerScopeId == scope) && $0.matches(query) }
      .sorted { ($0.createdAt ?? 0) > ($1.createdAt ?? 0) }
  }
  private var yours: [NativeCron] { sorted(model.owned.filter { $0.archived != true }) }
  private var shared: [NativeCron] { sorted(model.shared.filter { $0.archived != true }) }
  private var archived: [NativeCron] {
    sorted((model.owned + model.shared).filter { $0.archived == true })
  }
  private var tabs: [(name: String, count: Int)] {
    [("Yours", yours.filter(\.enabled).count)]
      + (shared.isEmpty ? [] : [("Shared", shared.filter(\.enabled).count)])
      + (archived.isEmpty && tab != "Archived" ? [] : [("Archived", archived.count)])
  }
  private var crons: [NativeCron] {
    switch tab {
    case "Shared": shared
    case "Archived": archived
    default: yours.filter(\.enabled)
    }
  }
  private var disabled: [NativeCron] { tab == "Yours" ? yours.filter { !$0.enabled } : [] }
  private func row(_ cron: NativeCron) -> some View {
    NavigationLink {
      NativeCronDetail(model: model, original: cron, user: user)
    } label: {
      VStack(alignment: .leading, spacing: 6) {
        Text(cron.label).font(.headline).lineLimit(2)
        HStack(spacing: 6) {
          if ScopeKind(scopeId: cron.ownerScopeId) != .personal, let scope = cron.scopeName {
            Text(scope).lineLimit(1)
            Text("·")
          }
          Text(cron.runSummary())
        }.font(.caption).foregroundStyle(.secondary)
      }.padding(.vertical, 6)
    }
  }
  var body: some View {
    QMList {
      if tabs.count > 1 {
        Picker("Show", selection: $tab) {
          ForEach(tabs, id: \.name) { Text("\($0.name) \($0.count)").tag($0.name) }
        }.pickerStyle(.segmented)
      }
      if let error = model.error {
        Text(error).foregroundStyle(.red)
        Button("Retry loading") { Task { await model.load() } }.disabled(model.loading)
      }
      ForEach(crons) { row($0) }
      if !disabled.isEmpty {
        Section {
          if showDisabled { ForEach(disabled) { row($0) } }
        } header: {
          Button("\(showDisabled ? "Hide" : "Show") disabled \(disabled.count)") {
            withAnimation { showDisabled.toggle() }
          }.font(.subheadline)
        }
      }
      if model.loading && !model.loaded && model.error == nil {
        NativeCollectionLoading(label: "Loading scheduled tasks", symbol: "clock")
      } else if crons.isEmpty && disabled.isEmpty && model.loaded && model.error == nil {
        if !query.isEmpty {
          ContentUnavailableView.search(text: query)
        } else {
          ContentUnavailableView(
            tab == "Shared"
              ? "No shared tasks"
              : tab == "Archived" ? "No archived tasks" : "No scheduled tasks",
            systemImage: "clock",
            description: Text(
              tab == "Shared"
                ? "Tasks shared with you will appear here."
                : tab == "Archived"
                  ? "Archived tasks will appear here."
                  : "Ask QM to schedule a task and it will appear here."))
        }
      }
    }
    .navigationTitle("Crons").searchable(text: $query)
    .scrollContentBackground(.hidden).background(QMTheme.paper)
    .toolbar { Button("New cron", systemImage: "plus") { creating = true } }
    .task { await model.load() }.refreshable { await model.load() }
    .modifier(
      NativeCollectionRefresh(
        active: model.loading && (model.loaded || model.error != nil) && !model.busy,
        label: "Refreshing scheduled tasks")
    )
    .sheet(
      isPresented: $creating, onDismiss: { Task { await model.load() } },
      content: {
        NativeCronCreation(client: model.client, user: user)
      })
  }
}

struct NativeCronDetail: View {
  @Bindable var model: CronsModel
  let original: NativeCron
  let user: String
  @Environment(\.dismiss) private var dismiss
  @State private var runs: [NativeCronRun] = []
  @State private var historyError: String?
  @State private var loadingRuns = true
  @State private var runsLoaded = false
  @State private var editing = false
  @State private var deleting = false
  @State private var agentChat: ChatModel?
  private var cron: NativeCron {
    (model.owned + model.shared).first { $0.id == original.id } ?? original
  }
  private var mine: Bool { model.owned.contains { $0.id == cron.id } }
  private var canManage: Bool { cron.permission.map { $0 == "manage" } ?? mine }
  private var canRetire: Bool { cron.permission == "retire" }
  private var scheduleDetail: String {
    [
      cron.schedule.cron != nil ? cron.schedule.timezoneLabel : nil,
      cron.nextFire.map {
        "next \(NativeCron.Schedule.dateTime($0, timezone: cron.schedule.displayTimezone))"
      },
    ].compactMap { $0 }.joined(separator: " · ")
  }
  var body: some View {
    QMList {
      if let error = model.error { Text(error).foregroundStyle(.red) }
      if cron.awaitsAcceptance && canManage {
        Section {
          Text("This cron was shared with you. It runs as you once you turn it on.")
          HStack {
            Button("Decline", role: .destructive) { deleting = true }
            Spacer()
            Button("Turn on") { Task { _ = await model.mutate(cron, action: "enable") } }
              .buttonStyle(.borderedProminent)
          }.buttonStyle(.borderless)
        }.disabled(model.busy)
      }
      Section("Task") { Text(cron.task).textSelection(.enabled) }
      Section("Schedule") {
        VStack(alignment: .leading, spacing: 4) {
          Text(cron.schedule.label())
          if !scheduleDetail.isEmpty {
            Text(scheduleDetail).font(.caption).foregroundStyle(.secondary)
          }
        }
        LabeledContent(
          "Status", value: cron.archived == true ? "Archived" : cron.enabled ? "On" : "Paused")
        if let last = cron.lastFiredAt {
          LabeledContent("Last run", value: Date(timeIntervalSince1970: last / 1000).formatted())
        }
        if let scope = cron.scopeName { LabeledContent("Context", value: scope) }
        if canManage && cron.schedule.cron == nil {
          Button("Change with QM…", systemImage: "sparkles") { changeWithQM() }
        }
      }
      Section("Delivers to") {
        LabeledContent(mine ? "You" : "Its owner", value: cron.destinationLabel(mine: mine))
      }
      if canManage {
        Section {
          Button("Edit", systemImage: "pencil") { editing = true }
          if cron.archived != true {
            if cron.enabled {
              Button("Run now", systemImage: "play") {
                Task { if await model.mutate(cron, action: "run") { await loadRuns() } }
              }
            }
            Button(
              cron.enabled ? "Pause" : "Turn on",
              systemImage: cron.enabled ? "pause" : "play.circle"
            ) {
              Task { _ = await model.mutate(cron, action: cron.enabled ? "disable" : "enable") }
            }
          }
          Button(
            cron.archived == true ? "Unarchive" : "Archive",
            systemImage: cron.archived == true ? "arrow.uturn.backward" : "archivebox"
          ) {
            Task { _ = await model.mutate(cron, patch: ["archived": cron.archived != true]) }
          }
          Button("Delete cron", role: .destructive) { deleting = true }
        }.disabled(model.busy)
        Section("Recent runs") {
          if let note = cron.lastFireNote {
            VStack(alignment: .leading, spacing: 4) {
              Text(note.by.map { "Note from \($0)" } ?? "Note for the next run")
                .font(.caption).foregroundStyle(.secondary)
              Text(note.text).textSelection(.enabled)
            }
          }
          if let historyError { Text(historyError).foregroundStyle(.red) }
          if loadingRuns && !runsLoaded && historyError == nil {
            NativeCollectionLoading(label: "Loading runs", rows: 3)
          } else if runs.isEmpty && runsLoaded && historyError == nil {
            Text("No runs yet").foregroundStyle(.secondary)
          }
          ForEach(runs.sorted { $0.firedAt > $1.firedAt }) { run in
            VStack(alignment: .leading, spacing: 8) {
              Label {
                Text(
                  Date(timeIntervalSince1970: run.firedAt / 1000)
                    .formatted(date: .abbreviated, time: .shortened))
              } icon: {
                Image(systemName: "circle.fill").font(.system(size: 8)).foregroundStyle(run.tone)
              }.accessibilityHint(run.status ?? "completed")
              if let note = run.note {
                Text(note).foregroundStyle(.red).textSelection(.enabled)
              } else if let reply = run.reply {
                Text(reply).lineLimit(6).textSelection(.enabled)
              }
              if let id = run.sessionId {
                NavigationLink("Worklog") {
                  NativeConversationDestination(client: model.client, user: user, sessionID: id)
                }
              }
            }.padding(.vertical, 6)
          }
          Button("Refresh runs") { Task { await loadRuns() } }.disabled(loadingRuns)
        }
      } else if canRetire {
        Section {
          if cron.enabled && cron.archived != true {
            Button("Pause", systemImage: "pause") {
              Task { _ = await model.mutate(cron, action: "disable") }
            }
          }
          Button("Delete cron", role: .destructive) { deleting = true }
        }.disabled(model.busy)
      } else {
        Text("You can view this cron, but not change it.").foregroundStyle(.secondary)
      }
    }
    .navigationTitle(cron.label).navigationBarTitleDisplayMode(.inline)
    .scrollContentBackground(.hidden).background(QMTheme.paper)
    .modifier(
      NativeCollectionRefresh(
        active: (model.loading && !model.busy)
          || (loadingRuns && (runsLoaded || historyError != nil)),
        label: "Refreshing scheduled task")
    )
    .task { await loadRuns() }.refreshable {
      await model.load()
      await loadRuns()
    }
    .sheet(isPresented: $editing) { NativeCronEditor(model: model, cron: cron) }
    .navigationDestination(
      isPresented: Binding(get: { agentChat != nil }, set: { if !$0 { agentChat = nil } })
    ) {
      if let agentChat { ChatView(model: agentChat) }
    }
    .confirmationDialog("Permanently delete this cron?", isPresented: $deleting) {
      Button("Delete cron", role: .destructive) {
        Task { if await model.mutate(cron, deleting: true) { dismiss() } }
      }
    } message: {
      Text("This cannot be undone. Archive it to keep its history instead.")
    }
  }
  private func changeWithQM() {
    let chat = ChatModel(
      conversation: .draft(user: user), client: model.client, user: user, knownSession: false)
    chat.draft =
      "Help me edit cron \(cron.id) (\"\(cron.label)\"). Its current schedule is \(cron.schedule.label()). Ask what I want changed, then update its task, schedule, timezone, destination, or run mode as requested."
    chat.saveDraft()
    agentChat = chat
  }
  private func loadRuns() async {
    guard canManage else { return }
    loadingRuns = true
    defer { loadingRuns = false }
    do {
      let result: NativeCronRuns = try await model.client.fetch(
        "api/crons/\(cron.id.apiComponent)/runs", query: [.init(name: "limit", value: "20")])
      try Task.checkCancellation()
      runs = result.runs
      runsLoaded = true
      historyError = nil
    } catch { if !Task.isCancelled { historyError = error.localizedDescription } }
  }
}

struct NativeCronEditor: View {
  enum Kind: String, CaseIterable, Identifiable {
    case hourly = "Hourly"
    case daily = "Daily"
    case weekdays = "Weekdays"
    case weekly = "Weekly"
    case custom = "Custom"
    var id: String { rawValue }
  }
  @Bindable var model: CronsModel
  let cron: NativeCron
  @Environment(\.dismiss) private var dismiss
  @State private var title: String
  @State private var task: String
  @State private var kind: Kind
  @State private var time: Date
  @State private var minute: Int
  @State private var day: Int
  @State private var expression: String
  @State private var timezone: String
  @State private var error: String?
  private static var utc: Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = .gmt
    return calendar
  }
  init(model: CronsModel, cron: NativeCron) {
    self.model = model
    self.cron = cron
    _title = State(initialValue: cron.title ?? "")
    _task = State(initialValue: cron.task)
    _expression = State(initialValue: cron.schedule.cron ?? "")
    _timezone = State(initialValue: cron.schedule.calendarTimezone)
    var kind = Kind.custom
    var hour = 9
    var minute = 0
    var day = 1
    switch cron.schedule.cron.flatMap(CronPreset.init(expression:)) {
    case .hourly(let m)?: (kind, minute) = (Kind.hourly, m)
    case .daily(let h, let m)?: (kind, hour, minute) = (Kind.daily, h, m)
    case .weekdays(let h, let m)?: (kind, hour, minute) = (Kind.weekdays, h, m)
    case .weekly(let d, let h, let m)?: (kind, day, hour, minute) = (Kind.weekly, d, h, m)
    case nil: break
    }
    _kind = State(initialValue: kind)
    _minute = State(initialValue: minute)
    _day = State(initialValue: day)
    _time = State(
      initialValue: Self.utc.date(
        from: DateComponents(year: 2000, month: 1, day: 1, hour: hour, minute: minute)) ?? .now)
  }
  private var preset: CronPreset? {
    let clock = Self.utc.dateComponents([.hour, .minute], from: time)
    let (hour, minute) = (clock.hour ?? 9, clock.minute ?? 0)
    switch kind {
    case .hourly: return .hourly(minute: self.minute)
    case .daily: return .daily(hour: hour, minute: minute)
    case .weekdays: return .weekdays(hour: hour, minute: minute)
    case .weekly: return .weekly(day: day, hour: hour, minute: minute)
    case .custom: return nil
    }
  }
  private var calendarExpression: String {
    preset?.expression ?? expression.split(whereSeparator: \.isWhitespace).joined(separator: " ")
  }
  private var timezones: [String] {
    Array(Set(TimeZone.knownTimeZoneIdentifiers + [timezone])).sorted()
  }
  var body: some View {
    NavigationStack {
      QMForm {
        Section("Task") {
          TextField("Title", text: $title)
          if cron.canEditTask {
            TextEditor(text: $task).frame(minHeight: 140)
          } else {
            Text(cron.task)
            Text("Use QM to change this cron’s behavior.").font(.caption)
          }
        }
        if cron.schedule.cron != nil { scheduleSection }
        if let error = error ?? model.error { Text(error).foregroundStyle(.red) }
      }
      .disabled(model.busy).navigationTitle("Edit cron")
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }.disabled(model.busy)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button {
            Task { await save() }
          } label: {
            NativeActionLabel(title: "Save", busyTitle: "Saving…", busy: model.busy, compact: true)
          }.disabled(
            model.busy
              || (cron.canEditTask && task.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
        }
      }.interactiveDismissDisabled(model.busy)
    }
  }
  private var scheduleSection: some View {
    Section {
      Picker("How often", selection: $kind) {
        ForEach(Kind.allCases) { Text($0.rawValue).tag($0) }
      }
      switch kind {
      case .hourly:
        Picker("Minute past the hour", selection: $minute) {
          ForEach(0..<60, id: \.self) { Text(String(format: ":%02d", $0)).tag($0) }
        }
      case .custom:
        TextField("Cron expression", text: $expression).textInputAutocapitalization(.never)
          .autocorrectionDisabled().font(.body.monospaced())
      default:
        if kind == .weekly {
          Picker("Day", selection: $day) {
            ForEach(CronPreset.weekdayNames.indices, id: \.self) {
              Text(CronPreset.weekdayNames[$0]).tag($0)
            }
          }
        }
        DatePicker("Time", selection: $time, displayedComponents: .hourAndMinute)
          .environment(\.timeZone, .gmt)
      }
      Picker("Timezone", selection: $timezone) {
        ForEach(timezones, id: \.self) { Text($0).tag($0) }
      }.pickerStyle(.navigationLink)
    } header: {
      Text("Schedule")
    } footer: {
      Text(
        "\(NativeCron.Schedule(everyMs: nil, firstFireAt: nil, cron: calendarExpression, timezone: timezone).label()) · \(NativeCron.Schedule(everyMs: nil, firstFireAt: nil, cron: nil, timezone: timezone).timezoneLabel)"
      )
    }
  }
  private func save() async {
    var calendar: (cron: String, timezone: String)?
    if cron.schedule.cron != nil {
      guard calendarExpression.split(separator: " ").count == 5 else {
        error = "Enter a five-field cron expression."
        return
      }
      calendar = (calendarExpression, timezone)
    }
    let patch = cron.editPatch(title: title, task: task, calendar: calendar)
    if patch.isEmpty {
      dismiss()
      return
    }
    if await model.mutate(cron, patch: patch) {
      dismiss()
    }
  }
}

struct NativeCronCreation: View {
  let client: APIClient
  let user: String
  @Environment(\.dismiss) private var dismiss
  @State private var text = ""
  @State private var chat: ChatModel?
  var body: some View {
    NavigationStack {
      QMForm {
        Section {
          Text(
            "Describe what to do, how often, and where the result should go. QM will create the schedule and confirm it in chat."
          )
          TextEditor(text: $text).frame(minHeight: 160)
        }
        Button("Ask QM to set it up") {
          let model = ChatModel(
            conversation: .draft(user: user), client: client, user: user, knownSession: false)
          model.draft =
            "Set up a cron for me: \(text.trimmingCharacters(in: .whitespacesAndNewlines))\n\nUse your scheduling API, a calendar schedule with timezone for daily, weekly or monthly timing, and a short distinctive title. Confirm what you created."
          model.saveDraft()
          chat = model
        }.disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
      .navigationTitle("New cron")
      .toolbar { Button("Done") { dismiss() } }
      .navigationDestination(
        isPresented: Binding(get: { chat != nil }, set: { if !$0 { chat = nil } })
      ) {
        if let chat { ChatView(model: chat) }
      }
    }
  }
}
