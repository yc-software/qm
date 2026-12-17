import Foundation

struct NativeThinkingPresentation {
  let title: String
  let body: String

  init(text: String, live: Bool) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    let lines = trimmed.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
    let first = String(lines.first ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    var heading: String?
    let hashes = first.prefix(while: { $0 == "#" }).count
    if (1...6).contains(hashes), first.dropFirst(hashes).hasPrefix(" ") {
      heading = String(first.dropFirst(hashes + 1))
      if let suffix = heading?.range(of: " #", options: .backwards),
        heading?[suffix.upperBound...].allSatisfy({ $0 == "#" }) == true
      {
        heading = String(heading![..<suffix.lowerBound])
      }
    } else {
      for marker in ["**", "__"]
      where first.count > 4
        && first.hasPrefix(marker) && first.hasSuffix(marker)
      {
        heading = String(first.dropFirst(2).dropLast(2))
      }
    }
    if let heading, !heading.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      title = heading.trimmingCharacters(in: .whitespacesAndNewlines)
      body = lines.count > 1 ? String(lines[1]).trimmingCharacters(in: .whitespacesAndNewlines) : ""
    } else {
      title = live ? "Thinking" : "Thought"
      body = trimmed
    }
  }
}

struct NativeActivitySummary {
  let title: String
  let icon: String
  let duration: String?
  let animating: Bool
  let liveItemID: String?

  init(section: NativeChatTranscriptSection, reasoningText: (RunReasoning) -> String = { $0.text })
  {
    animating = section.status == .working
    liveItemID = animating ? section.items.last?.id : nil
    duration = section.workDuration.map(NativeTranscript.shared.worked)
    if let status = section.status, status != .working {
      title = status.rawValue
      icon = "wrench"
      return
    }
    if animating {
      if let last = section.items.last {
        switch last.content {
        case .work(let work):
          title =
            work.isThinking
            ? NativeThinkingPresentation(text: work.entry.text ?? "", live: true).title
            : work.label(active: last.active, turnFailed: last.turnFailed)
          icon = work.presentation(active: last.active, turnFailed: last.turnFailed).icon
        case .reasoning(let block):
          title = NativeThinkingPresentation(text: reasoningText(block), live: true).title
          icon = "brain"
        case .message:
          title = "Thinking"
          icon = "brain"
        }
      } else {
        title = "Thinking"
        icon = "brain"
      }
      return
    }
    let tools = section.items.compactMap { item -> (work: NativeWorkItem, active: Bool)? in
      guard case .work(let work) = item.content, !work.isThinking else { return nil }
      return (work, item.active)
    }
    title =
      tools.isEmpty
      ? "Thought"
      : NativeTranscript.shared.summary(
        tools.map { ($0.work, $0.active) },
        status: section.items.contains(where: \.turnFailed) ? "failed" : "complete")
    icon = tools.first?.work.presentation(active: false).icon ?? "brain"
  }
}
