import Foundation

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
  queuedRunIDs: Set<String> = [], liveActivity: [Item] = [], surface: String? = nil
) -> [ChatMessage] {
  var messages = chatMessages(items, surface: surface)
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
      run.finished ? chatMessages(run.activity, runID: run.runID, surface: surface) : []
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
      last?.presentationRole == "text" && last?.details?["phase"] == .string("final_answer")
      && last?.details?["demoted"] != .bool(true)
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

struct SubagentMail {
  let sessionID: String
  let title: String
  let kind: String

  init?(text: String?) {
    guard let text,
      let match = text.prefixMatch(
        of: /^<wake reason="subagent" name="([^"]*)" sessionId="([^"]+)" kind="([^"]+)"/)
    else { return nil }
    sessionID = Self.unescaped(String(match.2))
    let name = Self.unescaped(String(match.1)).trimmingCharacters(in: .whitespacesAndNewlines)
    title = name.isEmpty ? "Subagent" : name
    kind = String(match.3)
  }

  private static func unescaped(_ value: String) -> String {
    value.replacingOccurrences(of: "&quot;", with: "\"")
      .replacingOccurrences(of: "&lt;", with: "<")
      .replacingOccurrences(of: "&gt;", with: ">")
      .replacingOccurrences(of: "&amp;", with: "&")
  }

  var status: String {
    switch kind {
    case "final_answer": "finished"
    case "no_reply": "finished without a reply"
    case "awaiting_input": "needs an approval"
    case "errored": "failed"
    case "refused": "was refused"
    default: kind.replacingOccurrences(of: "_", with: " ")
    }
  }
}

enum ChatNotice {
  case approval(approved: Bool, command: String, scope: String?)
  case revision(action: String, speaker: String?, text: String)
  case subagent(SubagentMail)
  case stopped
  case status(String)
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
  var spoken = false
  var slackTimestamp: String?
  var edited = false
  var deleted = false
  var notice: ChatNotice?
}

func chatMessages(_ items: [Item], runID: String? = nil, surface: String? = nil)
  -> [ChatMessage]
{
  var builder = ChatMessageBuilder(currentRunID: runID, surface: surface)
  for entry in items { builder.add(entry) }
  return builder.messagesWithReferences()
}

private struct ChatMessageBuilder {
  var messages: [ChatMessage] = []
  var posts: [String: Item] = [:]
  var posted = false
  var lastText = ""
  var lastTextID: String?
  var lastTextPhase: String?
  var lastTextStep: String?
  var silent = false
  var playgroundIDs = Set<String>()
  var currentRunID: String?
  var surface: String?
  var activity: [Item] = []
  var turnStart = 0

  mutating func add(_ entry: Item) {
    let messageCount = messages.count
    if entry.presentationRole == "user", entry.steered != true || entry.turnId != nil {
      currentRunID = entry.turnId
    } else if let runID = entry.turnId {
      currentRunID = runID
    }
    if NativeWorkItem.supports(entry),
      !attachToolResult(entry, to: &messages, indices: Array(turnStart..<messages.count))
    {
      activity.append(entry)
    }
    switch entry.presentationRole {
    case "user": addUser(entry)
    case "text": addText(entry)
    case "tool_call":
      if entry.body?.action == "post", let callID = entry.callId { posts[callID] = entry }
    case "tool_result": addToolResult(entry)
    case "assistant": addAssistant(entry)
    case "delivery": addDelivery(entry)
    case "approval_resolved":
      if let approved = entry.approved, let command = entry.body?.command {
        messages.append(
          ChatMessage(
            id: entry.id, role: "notice", text: "",
            notice: .approval(approved: approved, command: command, scope: entry.body?.scope)))
      }
    case "system": addSystem(entry)
    default: break
    }
    attachActivity(entry, from: messageCount)
  }

  private var lastAssistantInTurn: Int? {
    messages.indices.last { $0 >= turnStart && messages[$0].role == "assistant" }
  }

  private mutating func addUser(_ entry: Item) {
    if entry.steered != true {
      activity = []
      turnStart = messages.count
      posts = [:]
      posted = false
      silent = false
      lastText = ""
      lastTextID = nil
      lastTextPhase = nil
      lastTextStep = nil
    }
    guard entry.isHidden != true,
      !(entry.details?["overheard"] == .bool(true)
        && entry.details?["sourceRole"] == .string("agent"))
    else { return }
    let written = entry.body?.display ?? entry.text ?? ""
    let text = surface == "slack" ? SlackText.markdown(written) : SlackText.mentionLinks(written)
    if let mail = SubagentMail(text: entry.text) {
      messages.append(ChatMessage(id: entry.id, role: "notice", text: "", notice: .subagent(mail)))
    } else if !text.isEmpty || !(entry.body?.attachments ?? []).isEmpty {
      messages.append(
        ChatMessage(
          id: entry.id, role: "user", text: text, files: entry.body?.attachments ?? [],
          speaker: entry.body?.name, speakerID: entry.details?["speakerId"]?.string,
          steered: entry.steered == true,
          spoken: entry.details?["source"]?["spoken"] == .bool(true),
          slackTimestamp: entry.messageTs))
    }
  }

  private mutating func addToolResult(_ entry: Item) {
    if entry.tool == "miniapp", entry.succeeded, let artifact = entry.body?.playground,
      artifact.kind == "playground", FilePreviewResource.path(for: artifact.artifactId) != nil,
      !artifact.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      playgroundIDs.insert(artifact.id).inserted
    {
      messages.append(
        ChatMessage(id: entry.id, role: "assistant", text: "", playgrounds: [artifact]))
    }
    if entry.tool == "finish_silently" && entry.body?.silent == true
      || entry.tool == "stay_silent" && entry.body?.ok == true
    {
      silent = true
    }
    if let callID = entry.callId, let post = posts.removeValue(forKey: callID),
      entry.succeeded
    {
      messages.append(
        ChatMessage(
          id: post.id, role: "assistant", text: post.body?.text ?? "",
          files: entry.body?.files ?? []))
      posted = true
    } else if entry.tool == "attach", entry.succeeded, let files = entry.body?.files,
      !files.isEmpty
    {
      messages.append(ChatMessage(id: entry.id, role: "assistant", text: "", files: files))
    }
  }

  private mutating func addAssistant(_ entry: Item) {
    if !posted && !silent {
      let text = entry.text?.isEmpty == false ? entry.text! : lastText
      if let last = messages.indices.last, messages[last].id == lastTextID,
        lastTextPhase != "commentary", activity.isEmpty,
        lastTextStep != nil, lastTextStep == entry.stepIdentity
      {
        messages[last].files += entry.body?.attachments ?? []
      } else if !text.isEmpty || !(entry.body?.attachments ?? []).isEmpty {
        messages.append(
          ChatMessage(
            id: entry.id, role: "assistant", text: text, files: entry.body?.attachments ?? [],
            speaker: entry.body?.name))
      }
    }
    posted = false
    silent = false
    lastText = ""
    lastTextID = nil
    lastTextPhase = nil
    lastTextStep = nil
    posts = [:]
  }

  private mutating func addText(_ entry: Item) {
    lastText = entry.text ?? ""
    lastTextPhase = entry.details?["phase"]?.string
    lastTextStep = entry.stepIdentity
    guard entry.isHidden != true, entry.details?["retracted"] == nil,
      entry.details?["prodded"] == nil,
      !lastText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return }
    lastTextID = entry.id
    messages.append(ChatMessage(id: entry.id, role: "assistant", text: lastText))
  }

  private mutating func addDelivery(_ entry: Item) {
    guard let files = entry.body?.files, !files.isEmpty else { return }
    if let last = lastAssistantInTurn {
      messages[last].files += files
    } else {
      messages.append(ChatMessage(id: entry.id, role: "assistant", text: "", files: files))
    }
  }

  private mutating func addSystem(_ entry: Item) {
    if entry.kind == "Retraction", let action = entry.body?.action,
      ["edited", "deleted"].contains(action), let timestamp = entry.messageTs, !timestamp.isEmpty
    {
      for index in messages.indices where messages[index].slackTimestamp == timestamp {
        if action == "edited" { messages[index].edited = true }
        if action == "deleted" { messages[index].deleted = true }
      }
      messages.append(
        ChatMessage(
          id: entry.id, role: "notice", text: "",
          notice: .revision(
            action: action, speaker: entry.body?.name, text: entry.body?.text ?? "")))
    } else if entry.kind == "Error", let message = entry.text {
      messages.append(ChatMessage(id: entry.id, role: "error", text: message))
    } else if entry.kind == "Stop" {
      messages.append(ChatMessage(id: entry.id, role: "notice", text: "", notice: .stopped))
    }
  }

  private mutating func attachActivity(_ entry: Item, from messageCount: Int) {
    if entry.presentationRole == "assistant", messageCount == messages.count,
      let first = activity.first
    {
      messages.append(ChatMessage(id: "activity:\(first.id)", role: "assistant", text: ""))
    }
    for index in messageCount..<messages.count {
      messages[index].runID = currentRunID
      messages[index].sequence = entry.seq
      messages[index].createdAt = entry.createdAt
      if ["assistant", "error"].contains(messages[index].role) {
        messages[index].activity = activity
        activity = []
      }
    }
  }

  func messagesWithReferences() -> [ChatMessage] {
    var messages = messages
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
