import Foundation

struct Identity: Decodable {
  let user: String
  let personalScope: String
  let companyName: String?
  let displayName: String?
  var suggestedActivities: [SuggestedActivity]? = nil
  var suggestedActivitiesGeneration: Bool? = nil
  var permissions: [String]? = nil
  var slackWorkspaceUrl: String? = nil
  var slackAppIconUrl: String? = nil
}

struct Conversation: Codable, Identifiable, Hashable {
  struct ForkOrigin: Codable, Hashable {
    let sessionId: String
    let title: String?
    var label: String {
      let name = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return name.isEmpty ? "another conversation" : name
    }
  }
  let id: String
  var scopeId: String
  let threadRef: String
  var surface: String?
  var canContinue: Bool?
  var title: String?
  var channelName: String?
  var lastActivityAt: Double?
  var createdAt: Double? = nil
  var working: Bool?
  var awaitingInput: Bool?
  var purpose: String? = nil
  var workingSince: Double? = nil
  var lastTurnFailed: Bool? = nil
  var pinned: Bool?
  var archived: Bool?
  var localOnly: Bool?
  var parentSessionId: String?
  var color: String?
  var forkedFrom: ForkOrigin?
  var forkBoundarySeq: Int?
  var unread: Bool?
  var mentions: Int?
  var subagents: Subagents? = nil
  var approvals: Approvals? = nil
  var meetingId: String? = nil
  var sideChat: SideChat? = nil

  struct SideChat: Codable, Hashable {
    var expanded: Bool?
  }

  struct Subagents: Codable, Hashable {
    var running: Int
    var waiting: Int
  }

  struct Approvals: Codable, Hashable {
    var pending: Int
    var latestAt: Double
  }

  static func draft(user: String, scopeId: String, channelName: String? = nil) -> Conversation {
    let id = UUID().uuidString.lowercased()
    return Conversation(
      id: id, scopeId: scopeId, threadRef: "web:\(user):\(id)", surface: "web",
      channelName: channelName, localOnly: true)
  }

  var isShared: Bool { [.group, .channel].contains(ScopeKind(scopeId: scopeId)) }

  var contextLabel: String? { sharedContextLabel(scopeId: scopeId, name: channelName) }

  private var slackArchivePath: String? {
    let parts = threadRef.split(separator: ":", omittingEmptySubsequences: false)
    guard parts.count == 2 || parts.count == 3, ["dm", "ch", "grp"].contains(parts[0]),
      !parts[1].isEmpty,
      parts[1].unicodeScalars.allSatisfy({
        $0.isASCII && $0.properties.isAlphabetic || ("0"..."9").contains($0)
      })
    else { return nil }
    guard parts.count == 3 else { return "/archives/\(parts[1])" }
    let stamp = parts[2].split(separator: ".", omittingEmptySubsequences: false)
    guard stamp.count == 2,
      stamp.allSatisfy({ !$0.isEmpty && $0.unicodeScalars.allSatisfy { ("0"..."9").contains($0) } })
    else { return nil }
    return "/archives/\(parts[1])/p\(stamp[0])\(stamp[1])"
  }

  var isSlackThread: Bool { slackArchivePath != nil }

  func slackURL(workspaceURL: String?) -> URL? {
    guard let workspaceURL, var components = URLComponents(string: workspaceURL),
      components.scheme == "https", let host = components.host,
      host.hasSuffix(".slack.com"), components.user == nil, components.password == nil,
      components.port == nil, let path = slackArchivePath
    else { return nil }
    components.path = path
    components.query = nil
    components.fragment = nil
    return components.url
  }

  var label: String {
    guard let title, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      return defaultTitle
    }
    return title
  }

  var defaultTitle: String {
    if localOnly == true { return "New conversation" }
    if let automation = surface.flatMap({ Self.automationRunLabels[$0] }) { return automation }
    if surface == "web" { return "Web chat" }
    switch ScopeKind(scopeId: scopeId) {
    case .channel: return sharedContextLabel(scopeId: scopeId, name: channelName) ?? "Channel"
    case .group: return groupDmText(channelName) ?? "Group DM"
    default: return surface == "slack" ? "Direct message" : "Untitled chat"
    }
  }

  private static let automationRunLabels = [
    "cron": "Cron run", "webhook": "Webhook run", "loop": "Loop run",
  ]

  var isAutomationRun: Bool { surface.map { Self.automationRunLabels[$0] != nil } ?? false }
  var activityAt: Double { lastActivityAt ?? createdAt ?? 0 }
  var needsInput: Bool { awaitingInput == true || (subagents?.waiting ?? 0) > 0 }
  var needsYou: Bool { needsInput || (unread == true && (mentions ?? 0) > 0) }
  var isSubagent: Bool { parentSessionId?.isEmpty == false }
  var isLinkedRootConversation: Bool { surface == "partner-chat" && !isSubagent }
  var canAttachFiles: Bool { !isLinkedRootConversation }
  var canReply: Bool { localOnly == true || canContinue == true }
}

func sharedContextLabel(scopeId: String, name: String?) -> String? {
  let name = name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  switch ScopeKind(scopeId: scopeId) {
  case .channel: return name.isEmpty ? "Shared channel" : "#" + name.drop { $0 == "#" }
  case .group: return groupDmText(name) ?? (name.isEmpty ? "Group" : name)
  default: return nil
  }
}

func groupDmText(_ name: String?) -> String? {
  let raw = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines).drop { $0 == "#" }
  let names =
    raw.hasPrefix("mpdm-")
    ? raw.dropFirst("mpdm-".count).components(separatedBy: "--").map { part in
      let trimmed = part.trimmingCharacters(in: .whitespaces)
      let suffix = trimmed.reversed().prefix { $0.isNumber }.count
      let base =
        suffix > 0 && trimmed.dropLast(suffix).hasSuffix("-")
        ? trimmed.dropLast(suffix + 1) : Substring(trimmed)
      return base.replacingOccurrences(of: "-", with: " ").trimmingCharacters(in: .whitespaces)
    }
    : raw.components(separatedBy: ",").map { $0.trimmingCharacters(in: .whitespaces) }
  let shown = names.filter { !$0.isEmpty }
  return shown.isEmpty ? nil : shown.joined(separator: ", ")
}

enum ConversationFilter: String, CaseIterable {
  case active = "Active"
  case waiting = "Waiting"
  case archived = "Archived"

  func includes(_ conversation: Conversation) -> Bool {
    switch self {
    case .archived: conversation.archived == true
    case .waiting: conversation.archived != true && conversation.awaitingInput == true
    case .active: conversation.archived != true
    }
  }
}

struct ConversationList: Decodable {
  let sessions: [Conversation]
  let nextCursor: String?

  private enum CodingKeys: String, CodingKey { case sessions, pinned, nextCursor }

  init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    sessions =
      try (values.decodeIfPresent([Conversation].self, forKey: .pinned) ?? [])
      + values.decode([Conversation].self, forKey: .sessions)
    nextCursor = try values.decodeIfPresent(String.self, forKey: .nextCursor)
  }
}

struct Transcript: Decodable {
  let latestPromptAt: Double?
  let items: [Item]
  let earlierItems: Int?
  let pins: [NativeConversationPin]?
  let session: Conversation?
  let goal: Conversation.Goal?

  private enum CodingKeys: String, CodingKey {
    case latestPromptAt, items, earlierItems, pins, session, goal
  }
  private struct LossyItem: Decodable {
    let item: Item?
    init(from decoder: Decoder) throws {
      do {
        item = try Item(from: decoder)
      } catch {
        Log.decoding.failure("Decoding transcript item", error)
        item = nil
      }
    }
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    latestPromptAt = try c.decodeIfPresent(Double.self, forKey: .latestPromptAt)
    items = try c.decode([LossyItem].self, forKey: .items).compactMap(\.item)
    earlierItems = try c.decodeIfPresent(Int.self, forKey: .earlierItems)
    pins = try c.decodeIfPresent([NativeConversationPin].self, forKey: .pins)
    session = try c.decodeIfPresent(Conversation.self, forKey: .session)
    goal = try c.decodeIfPresent(Conversation.Goal.self, forKey: .goal)
  }
}

struct NativeConversationPin: Decodable, Identifiable {
  let id: String
  let text: String?
  let entrySeq: Int?
  let preview: String?
  let addedBy: String
  let createdAt: Double
}

struct DeliveredFile: Decodable {
  let name: String?
  let artifactId: String?
  var mimetype: String? = nil
  var sizeBytes: Int? = nil
}

struct Approval: Decodable, Identifiable {
  let requestId: String
  let sessionId: String?
  let command: String
  let matched: String?
  let reason: String?
  let purpose: String?
  let summary: String?
  let blocksInput: Bool?
  let executesOnApprove: Bool?
  let grantModes: GrantModes?
  let grantCovers: String?
  let grantCaution: String?
  let call: Call?
  let subagent: String?

  struct GrantModes: Decodable {
    let session: Bool
    let always: Bool
  }
  struct Call: Decodable {
    let tool: String
    let input: NativeActivityValue?
  }
  var id: String { requestId }
  var blocksComposer: Bool { blocksInput != false }
  var credentialAskID: String? {
    requestId.hasPrefix("keychain:") ? String(requestId.dropFirst("keychain:".count)) : nil
  }
  var isCredential: Bool { credentialAskID != nil }
  func allows(_ scope: String) -> Bool {
    scope == "once" || (scope == "session" && grantModes?.session != false)
      || (scope == "always" && grantModes?.always != false)
  }
}

struct ApprovalList: Decodable { let approvals: [Approval] }

struct RunInput: Decodable {
  struct Attachment: Decodable {
    let name: String
  }
  let runId: String
  let seq: Int?
  let text: String
  let createdAt: Double
  let attachments: [Attachment]?

  func isRecorded(in items: [Item]) -> Bool {
    items.contains {
      $0.presentationRole == "user" && ($0.turnId == runId || (seq != nil && $0.seq == seq))
    }
  }

  var message: ChatMessage {
    ChatMessage(
      id: "input:\(runId)", role: "user", text: text,
      files: (attachments ?? []).map { DeliveredFile(name: $0.name, artifactId: nil) },
      runID: runId, sequence: seq, createdAt: createdAt)
  }
}

struct ChatRunPresentation: Identifiable {
  let id: String
  var runID: String?
  var input: RunInput?
  var reply: String?
  var failure: String?
  var finished = false
  var activity: [Item] = []
}

func presentedChatMessages(
  _ items: [Item], runs: [ChatRunPresentation], activeRunID: String?,
  queuedRunIDs: Set<String> = [], liveActivity: [Item] = [],
  viewer: NativeTranscript.Viewer = .anonymous
) -> [ChatMessage] {
  var messages = chatMessages(items, viewer: viewer)
  if let activeRunID {
    let indices = messages.indices.filter { messages[$0].runID == activeRunID }
    for entry in liveActivity {
      _ = attachToolResult(entry, to: &messages, indices: indices)
    }
  }
  for run in runs {
    if let input = run.input, !input.isRecorded(in: items), !queuedRunIDs.contains(run.id),
      run.finished || activeRunID == nil || activeRunID == run.runID
    {
      let position =
        input.seq.flatMap { sequence in
          messages.firstIndex { ($0.sequence ?? Int.min) > sequence }
        } ?? messages.endIndex
      messages.insert(input.message, at: position)
    }
    let projected =
      run.finished ? chatMessages(run.activity, runID: run.runID, viewer: viewer) : []
    for var message in projected where !messages.contains(where: { $0.id == message.id }) {
      let presented = Set(messages.flatMap(\.activity).map(\.id))
      message.activity.removeAll { presented.contains($0.id) }
      let position =
        message.sequence.flatMap { sequence in
          messages.firstIndex { ($0.sequence ?? Int.min) > sequence }
        } ?? run.runID.flatMap { id in messages.lastIndex { $0.runID == id }.map { $0 + 1 } }
        ?? messages.endIndex
      messages.insert(message, at: position)
    }
    let projectedIDs = Set(projected.map(\.id))
    let delivered = run.activity.contains {
      projectedIDs.contains($0.id)
        && ($0.presentationRole == "assistant"
          || $0.presentationRole == "tool_call" && $0.body?.action == "post")
    }
    let last = run.activity.last
    let finalNarration =
      last?.isFinalAnswerText == true && last?.details?["demoted"] != .bool(true)
    let replyRecorded =
      (run.runID.map { hasRecordedRunReply(items, runID: $0) } ?? false)
      || delivered || finalNarration
    var seen = Set(messages.filter { $0.runID == run.runID }.flatMap(\.activity).map(\.id))
    var remainingActivity = run.activity.filter {
      NativeWorkItem.supports($0) && seen.insert($0.id).inserted
    }
    let indices = messages.indices.filter { messages[$0].runID == run.runID }
    remainingActivity.removeAll {
      attachToolResult($0, to: &messages, indices: indices)
    }
    if run.finished, replyRecorded, let runID = run.runID,
      let first = remainingActivity.first,
      let index = messages.lastIndex(where: { $0.runID == runID && $0.role == "assistant" })
    {
      messages.insert(
        ChatMessage(
          id: "activity:\(first.id)", role: "assistant", text: "", runID: runID,
          activity: remainingActivity), at: index + 1)
    }
    func insertionAfterRun() -> Int {
      run.runID.flatMap { id in messages.lastIndex { $0.runID == id }.map { $0 + 1 } }
        ?? messages.endIndex
    }
    if let reply = run.reply, !reply.isEmpty, !replyRecorded {
      let position = insertionAfterRun()
      messages.insert(
        ChatMessage(
          id: "reply:\(run.id)", role: "assistant", text: reply, runID: run.runID,
          activity: remainingActivity),
        at: position)
    } else if run.finished, !remainingActivity.isEmpty,
      !messages.contains(where: { $0.runID == run.runID && $0.role == "assistant" })
    {
      let position = insertionAfterRun()
      messages.insert(
        ChatMessage(
          id: "activity:\(run.id)", role: "assistant", text: "", runID: run.runID,
          activity: remainingActivity),
        at: position)
    }
    if let failure = run.failure,
      run.runID == nil || !messages.contains(where: { $0.role == "error" && $0.runID == run.runID })
    {
      let position = insertionAfterRun()
      messages.insert(
        ChatMessage(id: "failure:\(run.id)", role: "error", text: failure, runID: run.runID),
        at: position)
    }
  }
  return messages
}

struct Run: Decodable {
  let status: String
  let partial: String?
  let result: RunResult?
  var replyComplete: Bool? = nil
  var input: RunInput? = nil
  var activity: [Item]? = nil
  var attempt: Int? = nil
  var partialStartOffset: Int? = nil
  var reasoning: [RunReasoning]? = nil
  var startedAt: Double? = nil
  var finishedAt: Double? = nil
  var stale: Bool? = nil
  var goal: Conversation.Goal? = nil
  var isFinished: Bool {
    status == "done" || status == "failed" || result != nil
  }
  var workDuration: Double? {
    guard let startedAt, let finishedAt, finishedAt >= startedAt else { return nil }
    return (finishedAt - startedAt) / 1000
  }
  var failure: String? {
    runFailure(
      status: status == "failed" ? status : result?.status, reason: result?.reason,
      refusalKind: result?.refusalKind)
  }
  var finalReply: String? { result?.stopped == true ? partial : result?.reply }
}

func runFailure(status: String?, reason: String?, refusalKind: String?) -> String? {
  guard refusalKind != "approval_denied", status == "failed" || status == "refused" else {
    return nil
  }
  return reason ?? "The task could not be completed."
}

struct SubagentMail: Decodable {
  let sessionID: String
  let title: String
  let note: String

  private enum CodingKeys: String, CodingKey {
    case sessionID = "sessionId"
    case title, note
  }
}

enum ChatNotice {
  case approval(verdict: String, what: String, approved: Bool, expired: Bool, covers: String?)
  case revision(action: String, label: String, text: String)
  case retracted(reason: String, text: String)
  case subagent(SubagentMail)
  case stopped(String)
  case status(String)
}

enum NativeWorkHeader: Hashable {
  case worked(String)
  case stopped(String)
}

struct ChatMessage: Identifiable {
  let id: String
  let role: String
  var text: String
  var files: [DeliveredFile] = []
  var referencedFiles: [DeliveredFile] = []
  var playgrounds: [NativePlayground] = []
  var speaker: String?
  var speakerID: String?
  var runID: String?
  var sequence: Int?
  var createdAt: Double?
  var activity: [Item] = []
  var steered = false
  var slackTimestamp: String?
  var edited = false
  var deleted = false
  var notice: ChatNotice?
  var plainText: String? = nil
  var earlier: [String] = []
  var via: String? = nil
  var continuing: String? = nil
  var reactions: [NativeTranscript.Row.Reaction] = []
  var workHeader: NativeWorkHeader? = nil
  var connections: [NativeTranscript.Row.Connection] = []
  var setups: [NativeTranscript.Row.Setup] = []
  var modelBudget: Bool? = nil
  var posted = false
}

func chatMessages(
  _ items: [Item], runID: String? = nil, viewer: NativeTranscript.Viewer = .anonymous
) -> [ChatMessage] {
  var entries: [Int: [Item]] = [:]
  var runs: [Int: String?] = [:]
  var currentRunID = runID
  for entry in items {
    if entry.presentationRole == "user", entry.steered != true || entry.turnId != nil {
      currentRunID = entry.turnId
    } else if let id = entry.turnId {
      currentRunID = id
    }
    guard let seq = entry.seq, entry.source != nil else { continue }
    entries[seq, default: []].append(entry)
    runs[seq] = currentRunID
  }
  var messages: [ChatMessage] = []
  var carried: [Item] = []
  for row in NativeTranscript.shared.rows(items, viewer: viewer) {
    var seen = Set<String>()
    var activity = Set(row.activity ?? []).sorted().flatMap { entries[$0] ?? [] }
      .filter { NativeWorkItem.supports($0) && seen.insert($0.id).inserted }
    let candidates = row.seq.flatMap { entries[$0] } ?? []
    let source = candidates.first { !NativeWorkItem.supports($0) } ?? candidates.first
    guard let anchor = source ?? activity.last,
      let seq = anchor.seq
    else {
      if let last = messages.lastIndex(where: { $0.role == "assistant" }) {
        messages[last].files += (row.files ?? []).map {
          DeliveredFile(name: $0.name, artifactId: $0.artifactId)
        }
      }
      continue
    }
    let workOnly =
      row.kind == "assistant" && (row.text ?? "").isEmpty && (row.files ?? []).isEmpty
      && (row.playgrounds ?? []).isEmpty && (row.connections ?? []).isEmpty
      && (row.setups ?? []).isEmpty
    if workOnly, source == nil, row.stopped == nil, row.stoppedAfter == nil {
      carried += activity
      continue
    }
    if row.kind == "user", row.steered != true, let first = carried.first, let last = carried.last {
      messages.append(
        ChatMessage(
          id: "activity:\(first.id)", role: "assistant", text: "",
          runID: runs[last.seq ?? seq] ?? nil, sequence: last.seq, createdAt: last.createdAt,
          activity: carried))
      carried = []
    }
    if ["assistant", "narration", "error"].contains(row.kind) {
      activity = carried + activity
      carried = []
    }
    let id =
      source == nil || workOnly
      ? activity.first.map { "activity:\($0.id)" } ?? anchor.id : anchor.id
    let files = (row.files ?? []).map { DeliveredFile(name: $0.name, artifactId: $0.artifactId) }
    func message(_ role: String, notice: ChatNotice? = nil) -> ChatMessage {
      var message = ChatMessage(
        id: id, role: role, text: notice == nil ? row.text ?? "" : "", files: files,
        runID: runs[seq] ?? nil, sequence: seq, createdAt: anchor.createdAt, notice: notice)
      message.plainText = row.copy
      message.reactions = row.reactions ?? []
      return message
    }
    switch row.kind {
    case "user":
      var user = message("user")
      user.speaker = row.speaker
      user.speakerID = row.speakerId
      user.steered = row.steered == true
      user.slackTimestamp = row.ts
      user.edited = row.edited == true
      user.deleted = row.deleted == true
      messages.append(user)
    case "subagent":
      if let mail = row.mail { messages.append(message("notice", notice: .subagent(mail))) }
    case "assistant", "narration":
      var reply = message("assistant")
      reply.sequence = row.at ?? seq
      reply.posted = anchor.presentationRole == "tool_call" && anchor.body?.action == "post"
      reply.activity = activity
      reply.via = row.via
      reply.continuing = row.continuing
      reply.earlier = row.earlier ?? []
      reply.connections = row.connections ?? []
      reply.setups = row.setups ?? []
      reply.workHeader =
        activity.isEmpty
        ? nil
        : row.stoppedAfter.map(NativeWorkHeader.stopped) ?? row.worked.map(NativeWorkHeader.worked)
      reply.playgrounds = (row.playgrounds ?? []).filter {
        FilePreviewResource.path(for: $0.artifactId) != nil
      }
      let shown =
        !reply.text.isEmpty || !files.isEmpty || !activity.isEmpty || !reply.playgrounds.isEmpty
        || !reply.connections.isEmpty || !reply.setups.isEmpty
      if shown { messages.append(reply) }
      if let stopped = row.stopped {
        messages.append(
          ChatMessage(
            id: shown ? "stopped:\(id)" : id, role: "notice", text: "", runID: reply.runID,
            sequence: seq, createdAt: anchor.createdAt, notice: .stopped(stopped)))
      }
    case "error":
      var failure = message("error")
      failure.activity = activity
      failure.modelBudget = row.modelConnect
      messages.append(failure)
    case "approval":
      if let approved = row.approved, let verdict = row.verdict, let what = row.what {
        messages.append(
          message(
            "notice",
            notice: .approval(
              verdict: verdict, what: what, approved: approved, expired: row.expired == true,
              covers: row.covers)))
      }
    case "revision":
      messages.append(
        message(
          "notice",
          notice: .revision(
            action: row.action ?? "edited", label: row.label ?? "", text: row.text ?? "")))
    case "retracted":
      messages.append(
        message("notice", notice: .retracted(reason: row.reason ?? "", text: row.text ?? "")))
    case "status": messages.append(message("notice", notice: .status(row.text ?? "")))
    default:
      Log.decoding.error("Unknown transcript row kind \(row.kind, privacy: .public)")
    }
  }
  var references: [String: DeliveredFile] = [:]
  for index in messages.indices {
    if messages[index].role == "user" { references = [:] }
    if case .subagent = messages[index].notice { references = [:] }
    for file in messages[index].files {
      if let name = file.name { references[name] = file }
    }
    messages[index].referencedFiles = Array(references.values)
  }
  return messages
}

private func attachToolResult(_ entry: Item, to messages: inout [ChatMessage], indices: [Int])
  -> Bool
{
  guard entry.presentationRole == "tool_result", let callID = entry.callId,
    let index = indices.last(where: { index in
      messages[index].activity.contains {
        $0.presentationRole == "tool_call" && $0.callId == callID
      }
    })
  else { return false }
  if !messages[index].activity.contains(where: { $0.id == entry.id }) {
    messages[index].activity.append(entry)
  }
  return true
}

struct RunResult: Decodable {
  let status: String
  let reply: String?
  let reason: String?
  let pendingApprovals: [Approval]?
  var refusalKind: String? = nil
  var stopped: Bool? = nil
}

struct ActiveRun: Decodable { let runId: String? }
struct Submission: Decodable {
  let runId: String?
  let status: String?
  let reason: String?
  let reply: String?
  let pendingApprovals: [Approval]?
  var refusalKind: String? = nil
  var stopped: Bool? = nil
  var steered: Bool? = nil
  var steerTs: String? = nil
  var isTerminalResult: Bool {
    ["ok", "failed", "refused", "pending_approval", "silent", "react"].contains(status ?? "")
  }
  var failure: String? { runFailure(status: status, reason: reason, refusalKind: refusalKind) }
  var finalReply: String? { stopped == true ? nil : reply }
}

struct PendingSend: Codable {
  let text: String
  let idempotencyKey: String
  var typed: String? = nil
  var mentions: [ChatMember]? = nil
  var attachments: [UploadAttachment]? = nil
  var runtime: RuntimeSelection? = nil
}

struct StreamEvent: Decodable {
  let type: String
  let name: String?
  let value: Value?

  var run: Run? {
    guard name == "run", let value, let status = value.status else { return nil }
    return Run(
      status: status, partial: value.partial, result: value.result,
      replyComplete: value.replyComplete, input: value.input, activity: value.activity,
      attempt: value.attempt, partialStartOffset: value.partialStartOffset,
      reasoning: value.reasoning, startedAt: value.startedAt, finishedAt: value.finishedAt)
  }

  struct Value: Decodable {
    let offset: Int?
    let startOffset: Int?
    let delta: String?
    let status: String?
    let partial: String?
    let result: RunResult?
    let replyComplete: Bool?
    let input: RunInput?
    let activity: [Item]?
    let attempt: Int?
    let partialStartOffset: Int?
    let reasoning: [RunReasoning]?
    let startedAt: Double?
    let finishedAt: Double?
    let step: String?
    let index: Int?
  }
}

struct StreamText {
  private(set) var text = ""
  private(set) var isFinalReply = false
  private(set) var startOffset = 0
  private(set) var reasoning: [RunReasoning] = []
  private var utf16Offset = 0
  private var attempt: Int?
  private var textBlockOffset: Int?
  private var textPosition: Int?
  private var reasoningPositions: [String: Int] = [:]
  private var nextPosition = 0

  var reasoningAfterText: Set<String> {
    guard let textPosition else { return [] }
    return Set(reasoningPositions.filter { $0.value > textPosition }.map(\.key))
  }

  mutating func apply(_ run: Run) {
    if let attempt = run.attempt, attempt != self.attempt {
      self = StreamText()
      self.attempt = attempt
    }
    let lastText = run.activity?.last {
      $0.presentationRole == "text_start" || $0.presentationRole == "text"
    }
    if lastText?.presentationRole == "text" { textPosition = nil }
    if let marker = run.activity?.last(where: { $0.presentationRole == "text_start" }),
      case .number(let offset) = marker.details?["streamOffset"]
    {
      let offset = NSDecimalNumber(decimal: offset).intValue
      if textBlockOffset != offset {
        textBlockOffset = offset
        textPosition = nil
      }
    }
    for block in run.reasoning ?? [] { mergeReasoning(block, offset: 0) }
    if let reply = run.finalReply {
      text = reply
      isFinalReply = true
      startOffset = 0
      utf16Offset = reply.utf16.count
      textPosition = nil
      if !reply.isEmpty { recordTextPosition() }
    } else if let partial = run.partial {
      text = partial
      isFinalReply = false
      startOffset = run.partialStartOffset ?? 0
      utf16Offset = startOffset + partial.utf16.count
      if lastText?.presentationRole == "text" {
        textPosition = nil
      } else if utf16Offset > (textBlockOffset ?? startOffset) {
        recordTextPosition()
      }
    }
    if let activity = run.activity {
      let persisted = Set(activity.compactMap(\.reasoningID))
      reasoning.removeAll { persisted.contains($0.id) }
    }
  }

  mutating func apply(_ event: StreamEvent) throws {
    if let run = event.run {
      apply(run)
    } else if event.name == "reasoning", let value = event.value, let step = value.step,
      let index = value.index, let offset = value.offset, let delta = value.delta
    {
      mergeReasoning(RunReasoning(step: step, index: index, text: delta), offset: offset)
    } else if event.name == "delta", let offset = event.value?.offset,
      let delta = event.value?.delta
    {
      let retainedStart = max(startOffset, event.value?.startOffset ?? 0)
      guard offset >= 0, offset <= max(utf16Offset, retainedStart) else {
        throw QMError.message("Reconnecting to the response…")
      }
      if retainedStart > startOffset {
        text = String(decoding: text.utf16.dropFirst(retainedStart - startOffset), as: UTF16.self)
        startOffset = retainedStart
        utf16Offset = max(utf16Offset, retainedStart)
      }
      let incoming = Array(delta.utf16)
      let overlap = utf16Offset - offset
      if overlap < incoming.count {
        let suffix = incoming.dropFirst(overlap)
        text.append(String(decoding: suffix, as: UTF16.self))
        utf16Offset += suffix.count
        recordTextPosition()
      }
    }
  }

  private mutating func mergeReasoning(_ block: RunReasoning, offset: Int) {
    let index = reasoning.firstIndex { $0.id == block.id }
    let current = index.map { reasoning[$0].text } ?? ""
    guard offset >= 0, offset <= current.utf16.count else { return }
    let text = String(decoding: current.utf16.prefix(offset), as: UTF16.self) + block.text
    guard text.utf16.count > current.utf16.count else { return }
    let updated = RunReasoning(step: block.step, index: block.index, text: text)
    if let index {
      reasoning[index] = updated
    } else {
      reasoning.removeAll { $0.step != block.step }
      reasoningPositions = reasoningPositions.filter { key, _ in reasoning.contains { $0.id == key }
      }
      reasoningPositions[block.id] = nextPosition
      nextPosition += 1
      reasoning.append(updated)
    }
  }

  private mutating func recordTextPosition() {
    guard textPosition == nil else { return }
    if textBlockOffset == nil { textBlockOffset = startOffset }
    textPosition = nextPosition
    nextPosition += 1
  }
}

enum QMError: LocalizedError {
  case message(String)
  case rejected(String)
  case signedOut

  var errorDescription: String? {
    switch self {
    case .message(let message), .rejected(let message): message
    case .signedOut: "Your session expired. Sign in again to continue."
    }
  }
}

struct ConversationUpdate: Decodable { let session: Conversation }

struct RequestedConversation: Equatable {
  let conversation: Conversation
  let sequence: Int?
  let id = UUID()
}

struct MeetingsAvailability: Decodable { let enabled: Bool }

func sidebarConversations(_ conversations: [Conversation]) -> [Conversation] {
  conversations.filter {
    !$0.isSubagent && !$0.isAutomationRun && $0.archived != true
      && ($0.sideChat == nil || $0.sideChat?.expanded == true)
  }
}

func hasRecordedRunReply(_ items: [Item], runID: String, includingPosts: Bool = true) -> Bool {
  var matchesRun = false
  var posts: [String: Bool] = [:]
  for entry in items {
    if entry.presentationRole == "user" {
      if entry.steered != true || entry.turnId != nil {
        matchesRun = entry.turnId == runID
      }
    } else if matchesRun && entry.presentationRole == "assistant" {
      return true
    } else if entry.presentationRole == "tool_call", entry.body?.action == "post",
      let callID = entry.callId
    {
      posts[callID] = matchesRun
    } else if entry.presentationRole == "tool_result", let callID = entry.callId,
      posts.removeValue(forKey: callID) == true, entry.succeeded == true, includingPosts
    {
      return true
    }
  }
  return false
}

struct SuggestedActivity: Decodable, Identifiable {
  let id: String
  let title: String
  let prompt: String
  let icon: String?
  var source: String? = nil
}

struct SuggestedActivitiesResponse: Decodable {
  let activities: [SuggestedActivity]
  let pending: Bool?
}
