import Foundation

extension NativeTranscript.Viewer {
  init(conversation: Conversation?, user: String, server: URL) {
    var origin = URLComponents()
    origin.scheme = server.scheme
    origin.host = server.host
    origin.port = server.port
    self.init(
      slack: conversation?.surface == "slack", readOnly: conversation?.canReply != true,
      user: user, origin: origin.string)
  }
}

extension NativeTranscript {
  struct GoalStrip: Decodable {
    let title: String
    let objective: String
    let worked: String
    let paused: Bool
  }

  struct Background: Decodable {
    struct Job: Decodable, Identifiable {
      let processId: String
      let command: String
      let purpose: String?
      let meta: String
      var id: String { processId }
    }
    struct Row: Decodable, Identifiable {
      let id: String
      let title: String
      let meta: String
    }
    let label: String?
    let jobs: [Job]
    let watches: [Row]
    let crons: [Row]
  }

  struct Swarm: Decodable {
    let summary: String?
    let statuses: [String: String]
  }

  struct Grants: Decodable {
    struct Grant: Decodable, Identifiable {
      let id: String
      let covers: String
      let lasts: String
    }
    let summary: String
    let grants: [Grant]
  }

  struct Unavailable: LocalizedError {
    let method: String
    var errorDescription: String? { "Could not prepare \(method) for display." }
  }

  func goalStrip(_ items: [Item], goal: Conversation.Goal, streaming: Bool) -> GoalStrip? {
    guard let goal = Self.encoded(goal) else { return nil }
    let key = "goal\(streaming)\(goal)" + items.map { String($0.sourceHash) }.joined(separator: ",")
    return memoized(key) {
      decoded(GoalStrip?.self, "goalStrip", Self.json(items), goal, streaming)
    } ?? nil
  }

  var resumePrompt: String { memoized("resumePrompt") { invoke("resumePrompt", []) } ?? "" }

  func display<T: Decodable>(
    _ type: T.Type, _ method: String, for raw: some Encodable
  ) throws -> T {
    guard let json = Self.encoded(raw), let labels = decoded(T.self, method, json) else {
      throw Unavailable(method: method)
    }
    return labels
  }
}
