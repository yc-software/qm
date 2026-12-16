import SwiftUI

struct NativeAgentTrail: View {
  let client: APIClient
  let user: String
  let conversationID: String
  let promptStartedAt: Double?
  let agentActivity: [NativeWorkItem]
  let tucked: Bool
  let viewport: CGFloat
  let listCap: CGFloat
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
      agentActivity: agentActivity, tucked: tucked, viewport: viewport, listCap: listCap,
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
  @State private var listHeight: CGFloat = 0
  @State private var restOfBar: CGFloat = 0
  @AppStorage("subagentAck") private var dismissed = ""
  @Environment(\.scenePhase) private var phase
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  let client: APIClient
  let user: String
  let promptStartedAt: Double?
  let agentActivity: [NativeWorkItem]
  let tucked: Bool
  let viewport: CGFloat
  let listCap: CGFloat
  let onOpen: (Conversation) -> Void

  init(
    client: APIClient, user: String, conversationID: String,
    promptStartedAt: Double?,
    agentActivity: [NativeWorkItem], tucked: Bool, viewport: CGFloat, listCap: CGFloat,
    isExpanded: Binding<Bool>, onOpen: @escaping (Conversation) -> Void
  ) {
    _isExpanded = isExpanded
    self.client = client
    self.user = user
    self.promptStartedAt = promptStartedAt
    self.agentActivity = agentActivity
    self.tucked = tucked
    self.viewport = viewport
    self.listCap = listCap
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
  private var agentActivityID: String {
    agentActivity.map { "\($0.id):\($0.result?.id ?? "")" }.joined(separator: "|")
  }

  var body: some View {
    let rows = NativeAgentBranch.live(
      model.branches, dismissed: Set(dismissed.split(separator: "\n").map(String.init)))
    let launches = pendingLaunches
    return VStack(spacing: 0) {
      if !rows.isEmpty || !launches.isEmpty {
        strip(rows, launches)
          .padding(.horizontal, tucked ? 12 : 0)
          .padding(.top, 4)
          .padding(.bottom, tucked ? -10 : 8)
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
    .task(id: "\(polling)-\(retry)-\(isExpanded)-\(agentActivityID)") {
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
    let single = count == 1 && !model.stale
    let waiting = rows.contains { $0.state == .waiting }
    let expanded = count == 1 || listExpanded || waiting
    let failed = !model.stale && rows.contains { $0.state == .failed }
    let summary =
      model.stale
      ? "Updates unavailable"
      : NativeAgentBranch.summary(rows, launching: launches.count)
    let rowsHeight = CGFloat(count) * (StripMetrics.row + StripMetrics.gap) - StripMetrics.gap
    let listLimit = max(0, min(listCap, viewport - restOfBar))
    let inset: CGFloat = tucked ? 13 : 6
    let panel: CGFloat = single ? 0 : 4
    let shape = UnevenRoundedRectangle(
      topLeadingRadius: 14, bottomLeadingRadius: 10, bottomTrailingRadius: 10,
      topTrailingRadius: 14)
    return VStack(alignment: .leading, spacing: 6) {
      if !single {
        stripSummary(summary, expanded: expanded)
          .foregroundStyle(failed ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
      }
      if expanded {
        ScrollView {
          stripRows(rows, launches, cardRoom: listLimit - rowsHeight)
            .onGeometryChange(for: CGFloat.self) {
              $0.size.height
            } action: { height in
              listHeight = height
            }
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(height: min(max(listHeight, rowsHeight), listLimit))
        .onGeometryChange(for: CGFloat.self) { list in
          (list.bounds(of: .conversationBar)?.height ?? list.size.height) - list.size.height
        } action: { height in
          if abs(height - restOfBar) >= 0.5 { restOfBar = height }
        }
        .onDisappear { listHeight = 0 }
        .padding(panel)
        .overlay {
          if !single {
            RoundedRectangle(cornerRadius: 10).strokeBorder(QMTheme.border, lineWidth: 1)
          }
        }
      }
    }
    .padding(.horizontal, 10).padding(.top, 6).padding(.bottom, inset)
    .background(QMTheme.sidebar.opacity(0.12 / 0.42), in: shape)
    .background(QMTheme.paper, in: shape)
    .overlay { shape.strokeBorder(QMTheme.border.opacity(0.82), lineWidth: 1) }
  }

  private func stripSummary(_ summary: String, expanded: Bool) -> some View {
    Button {
      listExpanded.toggle()
    } label: {
      HStack(spacing: 6) {
        Group {
          if model.stale {
            Image(systemName: "wifi.slash").font(.system(size: 11))
          } else {
            Image("Activity-bot").resizable().renderingMode(.template).scaledToFit()
          }
        }
        .frame(width: 13, height: 13)
        .accessibilityHidden(true)
        Text(summary).font(.caption).multilineTextAlignment(.leading)
          .fixedSize(horizontal: false, vertical: true)
        NativeDisclosureChevron(expanded: expanded)
          .animation(reduceMotion ? nil : .easeInOut(duration: 0.12), value: expanded)
      }
      .frame(maxWidth: .infinity, minHeight: 20, alignment: .leading)
      .contentShape(Rectangle().inset(by: -6))
    }
    .buttonStyle(.plain)
    .accessibilityLabel(summary)
    .accessibilityValue(expanded ? "Expanded" : "Collapsed")
    .accessibilityHint("Show or hide the subagents")
    .accessibilityIdentifier("agentDock")
    .geometryGroup()
  }

  private func stripRows(
    _ rows: [NativeAgentBranch], _ launches: [NativeWorkItem], cardRoom: CGFloat
  ) -> some View {
    let cardGap: CGFloat = 4
    let cardLimit = max(0, cardRoom - cardGap)
    return VStack(alignment: .leading, spacing: StripMetrics.gap) {
      ForEach(rows) { branch in
        VStack(alignment: .leading, spacing: cardGap) {
          HStack(spacing: 4) {
            stripRow(branch)
            if !model.stale { stripAction(branch) }
          }
          ForEach(model.approvals[branch.id] ?? []) { approval in
            HeightCeiling(height: cardLimit) {
              NativeApprovalCard(approval: approval, disabled: false) { approved, scope in
                await model.decide(approval, approved: approved, scope: scope)
              }
            }
            if let error = model.approvalErrors[approval.id] {
              Text(error).font(.caption).foregroundStyle(.red)
            }
          }
        }
        .padding(.leading, CGFloat(branch.depth - 1) * 14)
      }
      ForEach(launches) { item in launchRow(item, compact: true) }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private func stripRow(_ branch: NativeAgentBranch) -> some View {
    let working = branch.state == .working
    return Button {
      onOpen(branch.conversation)
    } label: {
      NativeAgentStripRow(
        name: branch.name, purpose: working ? branch.purpose : nil,
        working: working && !model.stale, failed: branch.state == .failed && !model.stale
      ) {
        NativeAgentStatus(branch: branch, stale: model.stale)
      }
    }
    .buttonStyle(.plain)
    .accessibilityElement(children: .combine)
    .accessibilityHint("View subagent conversation")
    .accessibilityIdentifier("agentShortcut-\(branch.id)")
  }

  @ViewBuilder private func stripAction(_ branch: NativeAgentBranch) -> some View {
    if branch.state == .failed {
      Button {
        let keys = dismissed.split(separator: "\n") + [Substring(branch.dismissalKey)]
        dismissed = keys.suffix(200).joined(separator: "\n")
      } label: {
        NativeAgentActionLabel(title: "Dismiss")
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Dismiss \(branch.name)")
      .accessibilityIdentifier("agentDismiss-\(branch.id)")
    } else if branch.state == .working {
      let stop = model.stops[branch.id]
      let title = stop?.label ?? "Stop"
      Button {
        Task { await model.stop(branch) }
      } label: {
        NativeAgentActionLabel(title: title)
      }
      .buttonStyle(.plain)
      .disabled(stop?.failed == false)
      .accessibilityLabel("\(title) \(branch.name)")
      .accessibilityIdentifier("agentStop-\(branch.id)")
    }
  }

  @ViewBuilder private func launchRow(_ item: NativeWorkItem, compact: Bool = false) -> some View {
    if let sessionID = item.agentSessionID, item.result != nil {
      NavigationLink {
        NativeConversationDestination(client: client, user: user, sessionID: sessionID)
      } label: {
        launchLabel(item, compact: compact)
      }
      .buttonStyle(.plain)
      .accessibilityHint("View subagent conversation")
    } else {
      launchLabel(item, compact: compact)
    }
  }

  private func launchLabel(_ item: NativeWorkItem, compact: Bool) -> some View {
    let name =
      [item.entry.body?.name, item.result?.details?["title"]?.string]
      .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
      .first { !$0.isEmpty } ?? "Subagent"
    let starting = item.result == nil
    return Group {
      if compact {
        NativeAgentStripRow(name: name, working: starting) {
          Text(starting ? "starting" : "started")
        }
      } else {
        HStack(spacing: 10) {
          NativeAgentMark(state: starting ? .working : nil, stale: false)
          Text(name).font(.subheadline).lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
          Text(starting ? "starting" : "started")
            .font(.caption).foregroundStyle(.secondary)
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
      }
    }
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
          NativeAgentRow(branch: branch, stale: model.stale)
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

  var body: some View {
    Group {
      if stale {
        Image(systemName: "wifi.slash").foregroundStyle(.secondary)
      } else {
        switch state {
        case .working:
          NativeWorkingMark()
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
    .font(.footnote.weight(.semibold))
    .frame(width: 22)
    .accessibilityHidden(true)
  }
}

private struct NativeAgentRow: View {
  let branch: NativeAgentBranch
  let stale: Bool

  var body: some View {
    HStack(spacing: 10) {
      NativeAgentMark(state: branch.state, stale: stale)
      VStack(alignment: .leading, spacing: 2) {
        Text(branch.name).font(.body)
        if let purpose = branch.purpose {
          Text(purpose).font(.subheadline).foregroundStyle(.secondary)
        }
        if let parent = branch.parentName {
          Text("Via \(parent)").font(.caption).foregroundStyle(.secondary)
        }
      }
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
    } else if branch.state == .working || branch.state == .waiting {
      TimelineView(.periodic(from: .now, by: 1)) { timeline in
        Text(branch.status(at: timeline.date))
      }
    } else {
      Text(branch.status(at: .now))
    }
  }
}

private enum StripMetrics {
  static let row: CGFloat = 24
  static let gap: CGFloat = 2
}

extension CoordinateSpaceProtocol where Self == NamedCoordinateSpace {
  static var conversationBar: NamedCoordinateSpace { .named("conversationBar") }
}

private struct HeightCeiling: Layout {
  let height: CGFloat

  private func lowered(_ proposal: ProposedViewSize) -> ProposedViewSize {
    ProposedViewSize(width: proposal.width, height: min(proposal.height ?? height, height))
  }

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    subviews.first?.sizeThatFits(lowered(proposal)) ?? .zero
  }

  func placeSubviews(
    in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()
  ) {
    subviews.first?.place(at: bounds.origin, proposal: lowered(proposal))
  }
}

private struct NativeAgentActionLabel: View {
  let title: String

  var body: some View {
    Text(title).font(.caption).foregroundStyle(.secondary)
      .padding(.horizontal, 6).frame(minHeight: StripMetrics.row)
      .contentShape(Rectangle())
  }
}

private struct NativeAgentStripRow<Status: View>: View {
  let name: String
  var purpose: String?
  var working = false
  var failed = false
  @ViewBuilder let status: () -> Status

  var body: some View {
    HStack(spacing: 6) {
      if working { NativeWorkingMark() }
      if failed {
        Image(systemName: "exclamationmark.triangle").font(.system(size: 12))
          .foregroundStyle(.red).accessibilityHidden(true)
      }
      Text(name)
      if let purpose {
        Text(purpose).foregroundStyle(.secondary).layoutPriority(-1)
      }
      status().monospacedDigit().fixedSize()
        .foregroundStyle(failed ? AnyShapeStyle(.red) : AnyShapeStyle(.secondary))
    }
    .font(.caption).lineLimit(1)
    .padding(.horizontal, 6).padding(.vertical, 3)
    .frame(maxWidth: .infinity, minHeight: StripMetrics.row, alignment: .leading)
    .contentShape(Rectangle())
  }
}
