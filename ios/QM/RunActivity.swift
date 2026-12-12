import ActivityKit
import Foundation

enum NativeActivityKind {
  case thinking, read, search, execute, write, publish, memory, history, background, agent

  init?(tool: String?, action: String?, background: Bool = false) {
    switch (tool, action) {
    case ("read", _), ("files", "read"), ("skills", "read"): self = .read
    case ("write", _), ("files", "write"): self = .write
    case ("search", _), ("tool_search", _): self = .search
    case ("execute", _): self = background ? .background : .execute
    case ("sandbox", "exec"): self = .execute
    case ("background", _): self = .background
    case ("apps", "publish"): self = .publish
    case ("memory", _): self = .memory
    case ("history", _): self = .history
    case ("sessions", _), ("subagents", _): self = .agent
    default: return nil
    }
  }

  var icon: String {
    switch self {
    case .thinking, .memory: "brain"
    case .read: "book-open"
    case .search: "search"
    case .execute, .background: "terminal"
    case .write: "pencil"
    case .publish: "rocket"
    case .history: "scroll-text"
    case .agent: "bot"
    }
  }

  var symbol: String {
    switch self {
    case .thinking, .memory: "brain"
    case .read: "book"
    case .search: "magnifyingglass"
    case .execute, .background: "terminal"
    case .write: "pencil"
    case .publish: "paperplane"
    case .history: "scroll"
    case .agent: "person.2"
    }
  }

  var label: String {
    switch self {
    case .thinking: "Thinking"
    case .read: "Reading file"
    case .search: "Searching"
    case .execute: "Running command"
    case .write: "Writing file"
    case .publish: "Publishing"
    case .memory: "Searching memory"
    case .history: "Searching history"
    case .background: "Managing process"
    case .agent: "Working with agents"
    }
  }
}

struct RunActivityAttributes: ActivityAttributes {
  struct ContentState: Codable, Hashable {
    enum Phase: String, Codable { case working, approval, done }

    var phase: Phase
    var tool: String?
    var action: String?
    var purpose: String?
    var background: Bool?

    private var kind: NativeActivityKind? {
      NativeActivityKind(tool: tool, action: action, background: background == true)
    }

    var label: String {
      switch phase {
      case .approval: return "Needs your approval"
      case .done: return "Done"
      case .working:
        let purpose = purpose?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return purpose.isEmpty ? kind?.label ?? "Working" : purpose
      }
    }

    var symbol: String {
      switch phase {
      case .approval: "hand.raised.fill"
      case .done: "checkmark.circle.fill"
      case .working: kind?.symbol ?? "sparkles"
      }
    }
  }

  var threadRef: String
  var title: String

  var url: URL? {
    var link = URLComponents()
    link.scheme = "qm"
    link.host = Self.linkHost
    link.queryItems = [.init(name: "thread", value: threadRef)]
    return link.url
  }

  static let linkHost = "conversation"

  static func threadRef(opening url: URL) -> String? {
    guard url.scheme == "qm", url.host() == linkHost else { return nil }
    return URLComponents(url: url, resolvingAgainstBaseURL: false)?
      .queryItems?.first { $0.name == "thread" }?.value
  }
}
