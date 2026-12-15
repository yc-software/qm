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
  @State private var listExpanded = false
  @Environment(\.scenePhase) private var phase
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
    return VStack(spacing: 0) {
      if !rows.isEmpty || !launches.isEmpty {
        strip(rows, launches).padding(.bottom, 10)
      }
    }
    .foregroundStyle(QMTheme.ink)
    .sheet(
      isPresented: $isExpanded,
      onDismiss: {
        guard let conversation = selectedConversation else { return }
        selectedConversation = nil
        onOpen(conversation)
      }
    ) {
      roster
    }
    .task(id: "\(polling)-\(retry)-\(isExpanded)-\(launchActivityID)") {
      guard polling else { return }
      while !Task.isCancelled {
        await model.refresh()
        guard
          isExpanded || !pendingLaunches.isEmpty
            || model.branches.contains(where: { $0.state == .working || $0.state == .waiting })
        else { return }
        do { try await Task.sleep(for: .seconds(5)) } catch { return }
      }
    }
  }

  private func strip(_ rows: [NativeAgentBranch], _ launches: [NativeWorkItem]) -> some View {
    let count = rows.count + launches.count
    let running = !launches.isEmpty || rows.contains { $0.state == .working }
    let waiting = rows.contains { $0.state == .waiting }
    let single = count == 1 && !model.stale
    let expanded = count == 1 || listExpanded || waiting
    let summary =
      model.stale
      ? "Updates unavailable" : NativeAgentBranch.summary(rows, launching: launches.count)
    return VStack(alignment: .leading, spacing: 0) {
      if !single {
        Button {
          listExpanded.toggle()
        } label: {
          HStack(spacing: 10) {
            NativeAgentMark(
              state: running ? .working : waiting ? .waiting : .failed, stale: model.stale)
            Text(summary).font(.footnote)
              .fixedSize(horizontal: false, vertical: true)
              .frame(maxWidth: .infinity, alignment: .leading)
            Image(systemName: "chevron.right")
              .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
              .rotationEffect(.degrees(expanded ? 90 : 0))
          }
          .padding(.horizontal, 14).frame(minHeight: 44)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(summary)
        .accessibilityValue(expanded ? "Expanded" : "Collapsed")
        .accessibilityHint("Show or hide the subagents")
        .accessibilityIdentifier("agentDock")
      }
      if expanded {
        if count > 4 {
          ScrollView { stripRows(rows, launches) }.frame(height: 200)
        } else {
          stripRows(rows, launches)
        }
      }
    }
    .background(QMTheme.surface)
    .clipShape(RoundedRectangle(cornerRadius: 16))
    .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(QMTheme.border, lineWidth: 1) }
  }

  private func stripRows(_ rows: [NativeAgentBranch], _ launches: [NativeWorkItem]) -> some View {
    VStack(spacing: 0) {
      ForEach(rows) { branch in
        Button {
          onOpen(branch.conversation)
        } label: {
          NativeAgentRow(branch: branch, stale: model.stale)
            .padding(.leading, CGFloat(branch.depth - 1) * 14)
            .padding(.horizontal, 14).frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityHint("View subagent conversation")
        .accessibilityIdentifier("agentShortcut-\(branch.id)")
      }
      ForEach(launches) { item in launchRow(item).padding(.horizontal, 14) }
    }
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

  private func launchLabel(_ item: NativeWorkItem) -> some View {
    let name =
      [item.entry.body?.name, item.result?.details?["title"]?.string]
      .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
      .first { !$0.isEmpty } ?? "Subagent"
    return HStack(spacing: 10) {
      NativeAgentMark(state: .working, stale: false)
      Text(name).font(.subheadline).lineLimit(1)
        .frame(maxWidth: .infinity, alignment: .leading)
      Text(item.result == nil ? "starting" : "started")
        .font(.caption).foregroundStyle(.secondary)
    }
    .frame(minHeight: 44)
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier(
      item.result == nil ? "agentStarting-\(item.id)" : "agentStarted-\(item.id)")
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
  let state: NativeAgentBranch.State
  let stale: Bool

  var body: some View {
    Group {
      if stale {
        Image(systemName: "wifi.slash").foregroundStyle(.secondary)
      } else {
        switch state {
        case .working:
          NativeWave().frame(width: 19, height: 12).foregroundStyle(.blue)
        case .waiting:
          Image(systemName: "exclamationmark.circle").foregroundStyle(QMTheme.warning)
        case .failed:
          Image(systemName: "exclamationmark.triangle").foregroundStyle(.red)
        case .returned:
          Image(systemName: "checkmark").foregroundStyle(.secondary)
        }
      }
    }
    .font(.footnote.weight(.semibold))
    .frame(width: 22)
    .accessibilityHidden(true)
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
      status.font(.caption).monospacedDigit()
        .foregroundStyle(
          branch.state == .failed && !stale ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
    }
  }

  @ViewBuilder private var status: some View {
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
