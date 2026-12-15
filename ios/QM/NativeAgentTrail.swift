import SwiftUI

struct NativeAgentTrail: View {
  let client: APIClient
  let user: String
  let conversationID: String
  let promptStartedAt: Double?
  let agentActivity: [NativeWorkItem]
  @Binding var isExpanded: Bool
  let onOpen: (Conversation) -> Void

  private struct Identity: Hashable {
    let client: ObjectIdentifier
    let generation: UUID
    let user: String
    let conversation: String
  }

  var body: some View {
    NativeAgentTrailContent(
      client: client, user: user, conversationID: conversationID,
      promptStartedAt: promptStartedAt,
      agentActivity: agentActivity,
      isExpanded: $isExpanded, onOpen: onOpen
    )
    .id(
      Identity(
        client: ObjectIdentifier(client), generation: client.generation,
        user: user, conversation: conversationID))
  }
}

private struct NativeAgentTrailContent: View {
  @Binding var isExpanded: Bool
  @State private var model: NativeAgentTrailModel
  @State private var selectedConversation: Conversation?
  @State private var retry = 0
  @State private var showingRows = false
  @State private var settledResults: Set<String> = []
  @Environment(\.scenePhase) private var phase
  @Environment(\.isEnabled) private var enabled
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let client: APIClient
  let user: String
  let promptStartedAt: Double?
  let agentActivity: [NativeWorkItem]
  let onOpen: (Conversation) -> Void

  init(
    client: APIClient, user: String, conversationID: String,
    promptStartedAt: Double?,
    agentActivity: [NativeWorkItem],
    isExpanded: Binding<Bool>, onOpen: @escaping (Conversation) -> Void
  ) {
    _isExpanded = isExpanded
    self.client = client
    self.user = user
    self.promptStartedAt = promptStartedAt
    self.agentActivity = agentActivity
    self.onOpen = onOpen
    _model = State(
      initialValue: NativeAgentTrailModel(client: client, conversationID: conversationID))
  }

  private var polling: Bool { phase == .active }
  private var current: [NativeAgentBranch] {
    NativeAgentBranch.current(model.branches, since: promptStartedAt)
  }
  private var previous: [NativeAgentBranch] {
    let currentIDs = Set(current.map(\.id))
    return model.branches.filter { !currentIDs.contains($0.id) }
  }
  private var pendingLaunches: [NativeWorkItem] {
    NativeAgentBranch.pendingLaunches(agentActivity, listed: model.branches)
  }
  private var launchActivityID: String {
    agentActivity.filter { $0.opensAgents && $0.entry.body?.action == "open" }
      .map { "\($0.id):\($0.result?.id ?? "")" }.joined(separator: "|")
  }

  var body: some View {
    let rows = NativeAgentBranch.live(model.branches, since: promptStartedAt)
    let launches = pendingLaunches
    let count = rows.count + launches.count
    let single = count == 1 && !model.stale
    let shown = enabled && count > 0
    return VStack(spacing: 0) {
      if shown {
        ZStack(alignment: .bottomLeading) {
          if single {
            line(rows.first, launches.first)
          } else {
            summary(rows, launches)
          }
        }
        .font(.caption)
        .padding(.leading, 20).padding(.trailing, 68)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(alignment: .bottom) { NativeAgentScrim() }
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .transition(AnyTransition.opacity.combined(with: .offset(y: 6)))
      }
    }
    .animation(reduceMotion ? nil : .smooth(duration: 0.3), value: shown)
    .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: single)
    .foregroundStyle(QMTheme.ink)
    .onChange(of: shown && !single) { _, listed in
      if !listed { showingRows = false }
    }
    .sheet(isPresented: $isExpanded, onDismiss: { openSelected() }) { roster }
    .task(id: "\(polling)-\(retry)-\(isExpanded)-\(launchActivityID)") {
      guard polling else { return }
      while !Task.isCancelled {
        await model.refresh()
        if Task.isCancelled { return }
        settledResults = Set(agentActivity.compactMap { $0.result?.id })
        guard
          isExpanded || !pendingLaunches.isEmpty
            || model.branches.contains(where: { $0.state == .working || $0.state == .waiting })
        else { return }
        do { try await Task.sleep(for: .seconds(5)) } catch { return }
      }
    }
  }

  private func isStarting(_ item: NativeWorkItem) -> Bool {
    item.result.map { !settledResults.contains($0.id) } ?? true
  }

  private func openSelected() {
    guard let conversation = selectedConversation else { return }
    selectedConversation = nil
    onOpen(conversation)
  }

  private func tone(_ rows: [NativeAgentBranch]) -> AnyShapeStyle {
    if model.stale { return AnyShapeStyle(.secondary) }
    if rows.contains(where: { $0.state == .waiting }) { return AnyShapeStyle(QMTheme.warning) }
    if rows.contains(where: { $0.state == .failed }) { return AnyShapeStyle(.red) }
    return AnyShapeStyle(.secondary)
  }

  private func line(_ branch: NativeAgentBranch?, _ launch: NativeWorkItem?) -> some View {
    let starting = launch.map { isStarting($0) } ?? false
    let state: NativeAgentBranch.State? = branch?.state ?? (starting ? .working : nil)
    let name = branch?.name ?? launch.map { launchName($0) } ?? "Subagent"
    let status = branch?.state.rawValue ?? (starting ? "starting" : "started")
    return Button {
      if let branch { onOpen(branch.conversation) }
    } label: {
      HStack(spacing: 6) {
        NativeAgentMark(state: state, stale: false, quiet: true)
        Group {
          Text(name).lineLimit(1)
          Text("·")
          if let branch {
            NativeAgentStatus(branch: branch, stale: false).fixedSize()
          } else {
            Text(status).fixedSize()
          }
        }
        .monospacedDigit()
        .foregroundStyle(tone(branch.map { [$0] } ?? []))
      }
      .agentLine()
    }
    .buttonStyle(.plain)
    .allowsHitTesting(branch != nil)
    .accessibilityRemoveTraits(branch == nil ? .isButton : [])
    .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: [branch?.id, status])
    .accessibilityLabel("\(name), \(status)")
    .accessibilityHint(branch == nil ? "" : "View subagent conversation")
    .accessibilityIdentifier(
      branch.map { "agentShortcut-\($0.id)" }
        ?? "agent\(starting ? "Starting" : "Started")-\(launch?.id ?? "")")
  }

  private func summary(_ rows: [NativeAgentBranch], _ launches: [NativeWorkItem]) -> some View {
    let starting = launches.filter { isStarting($0) }.count
    let running = starting > 0 || rows.contains { $0.state == .working }
    let waiting = rows.contains { $0.state == .waiting }
    let mark: NativeAgentBranch.State? =
      running ? .working : waiting ? .waiting : rows.isEmpty ? nil : .failed
    let text =
      model.stale
      ? "Updates unavailable"
      : NativeAgentBranch.summary(rows, starting: starting, started: launches.count - starting)
    return Button {
      showingRows.toggle()
    } label: {
      HStack(spacing: 6) {
        NativeAgentMark(state: mark, stale: model.stale, quiet: true)
        Group {
          Text(text).lineLimit(1).contentTransition(.numericText())
          Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).opacity(0.7)
            .accessibilityHidden(true)
        }
        .foregroundStyle(tone(rows))
      }
      .popover(isPresented: $showingRows, arrowEdge: .bottom) {
        list(rows, launches)
          .presentationCompactAdaptation(.popover)
          .onDisappear(perform: openSelected)
      }
      .agentLine()
    }
    .buttonStyle(.plain)
    .animation(reduceMotion ? nil : .smooth(duration: 0.3), value: text)
    .accessibilityLabel(text)
    .accessibilityHint("Show the subagents")
    .accessibilityIdentifier("agentDock")
  }

  private func list(_ rows: [NativeAgentBranch], _ launches: [NativeWorkItem]) -> some View {
    let entries = VStack(spacing: 0) {
      ForEach(rows) { branch in
        Button {
          selectedConversation = branch.conversation
          showingRows = false
        } label: {
          NativeAgentRow(branch: branch, stale: model.stale)
            .padding(.leading, CGFloat(branch.depth - 1) * 14)
            .padding(.horizontal, 16).frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityHint("View subagent conversation")
        .accessibilityIdentifier("agentShortcut-\(branch.id)")
      }
      ForEach(launches) { item in launchLabel(item).padding(.horizontal, 16) }
    }
    return Group {
      if rows.count + launches.count > 4 {
        ScrollView { entries }.frame(height: 200)
      } else {
        entries
      }
    }
    .padding(.vertical, 6)
    .frame(minWidth: 280, idealWidth: 320, maxWidth: 360, alignment: .leading)
    .foregroundStyle(QMTheme.ink)
  }

  @ViewBuilder private func launchRow(_ item: NativeWorkItem) -> some View {
    if let sessionID = item.agentSessionID, item.result != nil {
      NavigationLink {
        NativeConversationDestination(client: client, user: user, sessionID: sessionID)
      } label: {
        launchLabel(item)
      }
      .buttonStyle(.plain)
      .accessibilityHint("View subagent conversation")
    } else {
      launchLabel(item)
    }
  }

  private func launchName(_ item: NativeWorkItem) -> String {
    [item.entry.body?.name, item.result?.details?["title"]?.string]
      .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
      .first { !$0.isEmpty } ?? "Subagent"
  }

  private func launchLabel(_ item: NativeWorkItem) -> some View {
    let starting = isStarting(item)
    return HStack(spacing: 10) {
      NativeAgentMark(state: starting ? .working : nil, stale: false)
      Text(launchName(item)).font(.subheadline).lineLimit(1)
        .frame(maxWidth: .infinity, alignment: .leading)
      Text(starting ? "starting" : "started")
        .font(.caption).foregroundStyle(.secondary)
    }
    .frame(minHeight: 44)
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier(starting ? "agentStarting-\(item.id)" : "agentStarted-\(item.id)")
  }

  private var roster: some View {
    NavigationStack {
      Group {
        if model.updatedAt == nil, model.error == nil, pendingLaunches.isEmpty {
          ProgressView("Loading subagents…")
            .accessibilityIdentifier("agentRosterLoading")
        } else if model.branches.isEmpty, model.error == nil, pendingLaunches.isEmpty {
          ContentUnavailableView(
            "No subagents yet", systemImage: "point.3.connected.trianglepath.dotted",
            description: Text("Delegated work will appear here."))
        } else {
          List {
            if let error = model.error {
              Section { connectionNotice(error) }
            }
            if !current.isEmpty || !pendingLaunches.isEmpty {
              Section("Current work") {
                rosterRows(current)
                ForEach(pendingLaunches) { item in launchRow(item) }
              }
            }
            if !previous.isEmpty {
              Section("Earlier work") { rosterRows(previous) }
            }
            Section {
            } footer: {
              Text("Subagent conversations update automatically.")
                .font(.footnote).foregroundStyle(.secondary)
            }
          }
          .listStyle(.plain)
          .refreshable { await model.refresh() }
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .navigationTitle("Subagents")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("Done") { isExpanded = false }
        }
      }
      .accessibilityIdentifier("agentRoster")
    }
    .presentationDetents([.large])
    .presentationDragIndicator(.visible)
  }

  private func rosterRows(_ branches: [NativeAgentBranch]) -> some View {
    ForEach(branches) { branch in
      Button {
        selectedConversation = branch.conversation
        isExpanded = false
      } label: {
        HStack(spacing: 12) {
          NativeAgentRow(branch: branch, stale: model.stale, detailed: true)
          Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityElement(children: .combine)
      .accessibilityHint("View subagent conversation")
      .accessibilityIdentifier("agentBranch-\(branch.id)")
    }
  }

  private func connectionNotice(_ error: String) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Label(
        model.branches.isEmpty
          ? "Couldn’t load subagents" : "Updates unavailable · showing last known state",
        systemImage: "wifi.slash")
      Text(error).font(.caption)
      if let updatedAt = model.updatedAt {
        Text("Last checked \(updatedAt, style: .relative) ago").font(.caption)
      }
      Button {
        retry += 1
      } label: {
        HStack {
          Text("Retry")
          if model.loading { ProgressView() }
        }
        .frame(minHeight: 44)
      }
      .disabled(model.loading)
    }
    .foregroundStyle(.secondary)
  }
}

private struct NativeAgentMark: View {
  let state: NativeAgentBranch.State?
  let stale: Bool
  var quiet = false

  var body: some View {
    Group {
      if stale {
        Image(systemName: "wifi.slash").foregroundStyle(.secondary)
      } else {
        switch state {
        case .working:
          NativeWorkingMark(quiet: quiet)
        case .waiting:
          Image(systemName: "exclamationmark.circle").foregroundStyle(QMTheme.warning)
        case .failed:
          Image(systemName: "exclamationmark.triangle").foregroundStyle(.red)
        case .returned:
          Image(systemName: "checkmark").foregroundStyle(.secondary)
        case nil:
          Image(systemName: "arrow.triangle.branch").foregroundStyle(.secondary)
        }
      }
    }
    .font(quiet ? Font.caption2.weight(.semibold) : Font.footnote.weight(.semibold))
    .frame(width: quiet ? 16 : 22)
    .accessibilityHidden(true)
  }
}

private struct NativeAgentScrim: View {
  @ScaledMetric(relativeTo: .caption) private var line: CGFloat = 16

  var body: some View {
    LinearGradient(
      stops: [
        .init(color: QMTheme.paper.opacity(0), location: 0),
        .init(color: QMTheme.paper, location: max(0, 26 - line) / 48),
      ], startPoint: .top, endPoint: .bottom
    )
    .frame(height: 48)
    .allowsHitTesting(false)
  }
}

extension View {
  fileprivate func agentLine() -> some View {
    padding(.horizontal, 8).padding(.bottom, 22)
      .frame(minHeight: 60, alignment: .bottom)
      .contentShape(Rectangle())
  }
}

private struct NativeAgentRow: View {
  let branch: NativeAgentBranch
  let stale: Bool
  var detailed = false

  private var purpose: String? {
    guard detailed || branch.state == .working,
      let purpose = branch.conversation.purpose?.trimmingCharacters(in: .whitespacesAndNewlines),
      !purpose.isEmpty, purpose != branch.name
    else { return nil }
    return purpose
  }

  var body: some View {
    HStack(spacing: 10) {
      NativeAgentMark(state: branch.state, stale: stale)
      VStack(alignment: .leading, spacing: 2) {
        Text(branch.name).font(detailed ? .body : .subheadline)
        if let purpose {
          Text(purpose).font(detailed ? .subheadline : .caption).foregroundStyle(.secondary)
        }
        if detailed, let parent = branch.parentName {
          Text("Via \(parent)").font(.caption).foregroundStyle(.secondary)
        }
      }
      .lineLimit(detailed ? nil : 1)
      .multilineTextAlignment(.leading)
      .frame(maxWidth: .infinity, alignment: .leading)
      NativeAgentStatus(branch: branch, stale: stale).font(.caption).monospacedDigit()
        .foregroundStyle(
          branch.state == .failed && !stale ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
    }
  }
}

private struct NativeAgentStatus: View {
  let branch: NativeAgentBranch
  let stale: Bool

  var body: some View {
    if stale {
      Text("last known: \(branch.state.rawValue)")
    } else if branch.state == .working, let since = branch.conversation.workingSince {
      TimelineView(.periodic(from: .now, by: 1)) { timeline in
        Text(
          Duration.seconds(max(0, Int(timeline.date.timeIntervalSince1970 - since / 1000)))
            .formatted(
              .units(allowed: [.hours, .minutes, .seconds], width: .narrow, maximumUnitCount: 2)))
      }
    } else {
      Text(branch.state.rawValue)
    }
  }
}
