import Foundation

struct Identity: Decodable {
  let user: String
  let companyName: String?
  let displayName: String?
  var suggestedActivities: [SuggestedActivity]? = nil
  var suggestedActivitiesGeneration: Bool? = nil
  var permissions: [String]? = nil
  var slackWorkspaceUrl: String? = nil
  var slackAppIconUrl: String? = nil
}

struct Conversation: Codable, Identifiable, Hashable {
  struct Status: Codable, Hashable {
    let emoji: String
    let text: String
  }
  struct ForkOrigin: Codable, Hashable {
    let sessionId: String
    let title: String?
    var label: String {
      let name = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return name.isEmpty ? "another conversation" : name
    }
  }
  let id: String
  let scopeId: String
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
  var newChatMode: NewChatMode? = nil
  var parentSessionId: String?
  var status: Status?
  var color: String?
  var forkedFrom: ForkOrigin?
  var forkBoundarySeq: Int?
  var unread: Bool?
  var mentions: Int?
  var goal: Goal? = nil
  var subagents: Subagents? = nil
  var approvals: Approvals? = nil

  struct Subagents: Codable, Hashable {
    var running: Int
    var waiting: Int
  }

  struct Approvals: Codable, Hashable {
    var pending: Int
    var latestAt: Double
  }

  struct Goal: Codable, Hashable {
    let objective: String
    var status: String? = nil
    var paused: Bool { status == "paused" }
  }

  static func draft(
    user: String, scopeId: String? = nil, channelName: String? = nil, mode: NewChatMode? = nil
  ) -> Conversation {
    let id = UUID().uuidString.lowercased()
    return Conversation(
      id: id, scopeId: scopeId ?? "personal:\(user)", threadRef: "web:\(user):\(id)",
      surface: "web", channelName: channelName, localOnly: true,
      newChatMode: mode)
  }

  var isShared: Bool { [.group, .channel].contains(ScopeKind(scopeId: scopeId)) }

  var contextLabel: String? {
    if let channelName, !channelName.isEmpty { return channelName }
    switch ScopeKind(scopeId: scopeId) {
    case .personal: return nil
    case .group: return "Group conversation"
    case .channel: return "Slack channel"
    case nil: return "Shared conversation"
    }
  }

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
    if let title, !title.isEmpty { return title }
    if localOnly == true { return "New conversation" }
    if let channelName, !channelName.isEmpty {
      return ScopeKind(scopeId: scopeId) == .channel ? "#\(channelName)" : channelName
    }
    if surface == "web" { return "Web chat" }
    return surface == "slack" ? "Direct message" : "Untitled chat"
  }
  var needsInput: Bool { awaitingInput == true || (subagents?.waiting ?? 0) > 0 }
  var isSubagent: Bool { parentSessionId?.isEmpty == false }
  var isLinkedRootConversation: Bool { surface == "partner-chat" && !isSubagent }
  var canAttachFiles: Bool { !isLinkedRootConversation }
  var canReply: Bool { localOnly == true || canContinue == true }
}

enum ConversationFilter: String, CaseIterable {
  case active = "Active"
  case waiting = "Waiting"
  case archived = "Archived"

  func includes(_ conversation: Conversation) -> Bool {
    if self == .archived { return conversation.archived == true }
    guard conversation.archived != true else { return false }
    // Active is every open conversation; the list leads with the ones waiting on you.
    return self == .active || conversation.awaitingInput == true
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
    scope == "once" || (scope == "session" && grantModes?.session == true)
      || (scope == "always" && grantModes?.always == true)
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

struct RunResult: Decodable {
  let status: String
  let reply: String?
  let reason: String?
  let pendingApprovals: [Approval]?
  var refusalKind: String? = nil
  var stopped: Bool? = nil
  var sessionId: String? = nil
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
  var isTerminalResult: Bool {
    ["ok", "failed", "refused", "pending_approval", "silent", "react"].contains(status ?? "")
  }
  var failure: String? { runFailure(status: status, reason: reason, refusalKind: refusalKind) }
  var finalReply: String? { stopped == true ? nil : reply }
}

struct PendingSend: Codable {
  let text: String
  let idempotencyKey: String
  var attachments: [UploadAttachment]? = nil
  var runtime: RuntimeSelection? = nil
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

func sidebarConversations(_ conversations: [Conversation]) -> [Conversation] {
  conversations.filter { !$0.isSubagent }
}

struct SuggestedActivity: Decodable, Identifiable {
  let id: String
  let title: String
  let prompt: String
  let icon: String?
}

struct SuggestedActivitiesResponse: Decodable {
  let activities: [SuggestedActivity]
  let pending: Bool?
}
