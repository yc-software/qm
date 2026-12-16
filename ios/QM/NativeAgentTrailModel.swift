import Foundation

struct NativeAgentBranch: Identifiable, Equatable {
  enum State: String {
    case working
    case waiting
    case failed
    case returned = "done"
  }

  let conversation: Conversation
  let depth: Int
  let parentName: String?
  var id: String { conversation.id }
  var name: String { Self.name(conversation) }
  var purpose: String? {
    guard let purpose = conversation.purpose?.trimmingCharacters(in: .whitespacesAndNewlines),
      !purpose.isEmpty, purpose != name
    else { return nil }
    return purpose
  }
  var state: State {
    if conversation.awaitingInput == true { return .waiting }
    if conversation.working == true { return .working }
    return conversation.lastTurnFailed == true ? .failed : .returned
  }
  var dismissalKey: String {
    "\(id)@\(conversation.lastActivityAt ?? conversation.createdAt ?? 0)"
  }

  func status(at now: Date) -> String {
    let live = state == .working || state == .waiting
    let started = (live ? conversation.workingSince : nil) ?? conversation.createdAt
    let elapsed = started.map { start -> String in
      let end = live ? now.timeIntervalSince1970 * 1000 : conversation.lastActivityAt ?? start
      let seconds = max(0, ((end - start) / 1000).rounded())
      return Duration.seconds(seconds).formatted(
        .units(
          allowed: seconds < 3600 ? [.minutes, .seconds] : [.hours, .minutes], width: .narrow,
          fractionalPart: .hide(rounded: .down)))
    }
    if state == .working, let elapsed { return elapsed }
    return [state.rawValue, elapsed].compactMap { $0 }.joined(separator: " · ")
  }

  static func name(_ conversation: Conversation) -> String {
    for value in [conversation.title, conversation.purpose] {
      if let text = value?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
        return text
      }
    }
    return "Subagent"
  }

  static func rows(_ sessions: [Conversation], rootID: String) -> [Self] {
    var unique = Set([rootID])
    let sessions = sessions.filter { unique.insert($0.id).inserted }
    let byID = Dictionary(uniqueKeysWithValues: sessions.map { ($0.id, $0) })
    let children = Dictionary(grouping: sessions) { $0.parentSessionId ?? rootID }
    let roots = sessions.filter {
      $0.parentSessionId == rootID || byID[$0.parentSessionId ?? ""] == nil
    }
    var seen = Set<String>()
    var result: [Self] = []
    for root in roots + sessions where !seen.contains(root.id) {
      var stack = [(root, 1)]
      while let (session, depth) = stack.popLast() {
        guard seen.insert(session.id).inserted else { continue }
        let parentName = session.parentSessionId.flatMap { parent in
          parent == rootID ? nil : byID[parent].map(Self.name) ?? "another subagent"
        }
        result.append(.init(conversation: session, depth: depth, parentName: parentName))
        stack.append(contentsOf: (children[session.id] ?? []).reversed().map { ($0, depth + 1) })
      }
    }
    return result
  }

  static func current(
    _ rows: [Self], since promptStartedAt: Double? = nil
  ) -> [Self] {
    rows.filter { branch in
      if branch.state == .working || branch.state == .waiting { return true }
      guard let promptStartedAt,
        let lastActivityAt = branch.conversation.lastActivityAt
      else { return false }
      return lastActivityAt >= promptStartedAt
    }
  }

  static func live(_ rows: [Self], dismissed: Set<String> = []) -> [Self] {
    var depths: [String: Int] = [:]
    return rows.compactMap { branch -> Self? in
      let visible =
        branch.state != .returned
        && !(branch.state == .failed && dismissed.contains(branch.dismissalKey))
      let depth =
        (depths[branch.conversation.parentSessionId ?? ""] ?? 0) + (visible ? 1 : 0)
      depths[branch.id] = depth
      return visible
        ? .init(conversation: branch.conversation, depth: depth, parentName: branch.parentName)
        : nil
    }
  }

  static func summary(_ rows: [Self], launching: Int) -> String {
    let running = rows.filter { $0.state == .working }.count + launching
    let waiting = rows.filter { $0.state == .waiting }.count
    let failed = rows.filter { $0.state == .failed }.count
    return [
      running > 0 ? "\(running) subagent\(running == 1 ? "" : "s") running" : nil,
      waiting > 0 ? "\(waiting) need\(waiting == 1 ? "s" : "") you" : nil,
      failed > 0 ? "\(failed) failed" : nil,
    ].compactMap { $0 }.joined(separator: ", ")
  }

  static func pendingLaunches(_ activity: [NativeWorkItem], listed: [Self]) -> [NativeWorkItem] {
    let listedIDs = Set(listed.map(\.id))
    return activity.filter { item in
      guard item.entry.presentationRole == "tool_call", item.opensAgents,
        item.entry.body?.action == "open"
      else { return false }
      switch item.state(active: true) {
      case .running:
        return true
      case .complete:
        return item.agentSessionID.map { !listedIDs.contains($0) } ?? false
      case .failed, .approval, .unconfirmed:
        return false
      }
    }
  }
}

@MainActor @Observable
final class NativeAgentTrailModel {
  struct Stop {
    var failed = false
    let since: Double?
    var label: String { failed ? "Couldn’t stop" : "Stopping…" }
    func covers(_ branch: NativeAgentBranch) -> Bool {
      guard branch.state == .working else { return false }
      guard let since, let current = branch.conversation.workingSince else { return true }
      return since == current
    }
  }

  private(set) var branches: [NativeAgentBranch] = []
  private(set) var stops: [String: Stop] = [:]
  private(set) var updatedAt: Date?
  private(set) var error: String?
  private(set) var approvals: [String: [Approval]] = [:]
  private(set) var approvalErrors: [String: String] = [:]
  private var decided = Set<String>()
  var loading: Bool { loader.loading }
  var stale: Bool { error != nil }
  private let client: APIClient
  private let conversationID: String
  private let generation: UUID
  private let loader = LoadGuard()

  init(client: APIClient, conversationID: String) {
    self.client = client
    self.conversationID = conversationID
    generation = client.generation
  }

  func refresh() async {
    guard client.generation == generation else {
      branches = []
      updatedAt = nil
      error = nil
      return
    }
    let listed = await loader.run {
      try await client.fetch("api/sessions/\(conversationID.apiComponent)/children")
        as ConversationList
    } apply: { response in
      guard client.generation == generation else { return }
      branches = NativeAgentBranch.rows(response.sessions, rootID: conversationID)
      stops = stops.filter { id, stop in branches.contains { $0.id == id && stop.covers($0) } }
      updatedAt = .now
      error = nil
    } failed: { failure in
      guard client.generation == generation else {
        branches = []
        updatedAt = nil
        error = nil
        return
      }
      error = failure.localizedDescription
    }
    guard listed else { return }
    let waiting = branches.filter { $0.state == .waiting }.map(\.id)
    approvals = approvals.filter { waiting.contains($0.key) }
    for id in waiting {
      do {
        let list: ApprovalList = try await client.fetch(
          "api/sessions/\(id.apiComponent)/approvals")
        guard client.generation == generation, !Task.isCancelled else { return }
        guard branches.contains(where: { $0.id == id && $0.state == .waiting }) else { continue }
        approvals[id] = list.approvals.filter { !decided.contains($0.id) }
      } catch {
        Log.background.failure("Loading subagent approvals", error)
      }
    }
  }

  func decide(_ approval: Approval, approved: Bool, scope: String) async {
    guard approval.allows(scope) else { return }
    do {
      _ = try await client.decide(approval, approved: approved, scope: scope)
      decided.insert(approval.id)
      approvals = approvals.mapValues { $0.filter { $0.id != approval.id } }
      approvalErrors[approval.id] = nil
    } catch { approvalErrors[approval.id] = error.localizedDescription }
    await refresh()
  }

  func stop(_ branch: NativeAgentBranch) async {
    guard stops[branch.id]?.failed != false else { return }
    let threadRef = branch.conversation.threadRef
    stops[branch.id] = Stop(since: branch.conversation.workingSince)
    do {
      let active: QueuedInputsResponse = try await client.fetch(
        "api/runs/active", query: [.init(name: "threadRef", value: threadRef)])
      if let run = active.runId {
        try await client.stop(run, threadRef: threadRef)
      } else {
        stops[branch.id] = nil
      }
    } catch {
      Log.background.failure("Stopping a subagent", error)
      stops[branch.id]?.failed = true
    }
    await refresh()
  }
}
