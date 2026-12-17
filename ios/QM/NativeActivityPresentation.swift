import Foundation

struct NativeThinkingPresentation: Decodable {
  let title: String
  let body: String

  init(title: String, body: String) {
    self.title = title
    self.body = body
  }

  init(text: String, live: Bool) {
    self = NativeTranscript.shared.thinking(text, live: live)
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
    if case .worked(let label) = section.workHeader { duration = label } else { duration = nil }
    if let status = section.status, status != .working {
      title = status.rawValue
      icon = status == .interrupted ? "refresh-cw" : "wrench"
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
          title = NativeTranscript.shared.thinkingLabel(live: true)
          icon = "brain"
        }
      } else {
        title = NativeTranscript.shared.thinkingLabel(live: true)
        icon = "brain"
      }
      return
    }
    let tools = section.items.compactMap { item -> (work: NativeWorkItem, active: Bool)? in
      guard case .work(let work) = item.content, !work.isThinking else { return nil }
      return (work, item.active)
    }
    if case .stopped(let label) = section.workHeader {
      title = label
    } else if tools.isEmpty {
      title = NativeTranscript.shared.thinkingLabel(live: false)
    } else {
      title = NativeTranscript.shared.summary(
        tools.map { ($0.work, $0.active) },
        status: section.items.contains(where: \.turnFailed) ? "failed" : "complete")
    }
    icon = tools.first?.work.presentation(active: false).icon ?? "brain"
  }
}
