import Foundation
import Testing

@testable import QM

@MainActor
struct RunLiveActivityTests {
  final class Center: RunActivityCenter {
    var threads: [String] = []
    var tokens: AsyncStream<String>.Continuation?

    func start(_ attributes: RunActivityAttributes) -> AsyncStream<String>? {
      threads.append(attributes.threadRef)
      return AsyncStream { tokens = $0 }
    }

    func end(_ threadRef: String) async {
      threads.removeAll { $0 == threadRef }
      tokens?.finish()
    }
  }

  @Test func startsAtOnceAndRegistersOnceTheSendIsAccepted() async throws {
    let row = #"{"id":"s1","scopeId":"personal:test","threadRef":"web:test:1","title":"Deploy"}"#
    let server = NativeRouteProtocol.Server()
    server.reply("PUT /api/push/activity", #"{"ok":true}"#)
    server.reply("DELETE /api/push/activity", #"{"ok":true}"#)
    server.reply("GET /api/sessions/row", #"{"session":\#(row)}"#)
    let client = server.client()
    let center = Center()
    let activities = RunLiveActivities(center: center)
    let conversation = try JSONDecoder().decode(Conversation.self, from: Data(row.utf8))

    activities.begin(threadRef: "web:test:1", title: "Deploy", client: client)
    activities.begin(threadRef: "web:test:1", title: "Deploy", client: client)
    #expect(center.threads == ["web:test:1"])
    center.tokens?.yield("0a1b")
    await activities.endIdle(client: client)
    #expect(center.threads == ["web:test:1"])
    #expect(server.calls(to: "PUT /api/push/activity").isEmpty)
    await activities.sent(conversation, working: true, client: client)
    for _ in 0..<500 where server.calls(to: "PUT /api/push/activity").isEmpty {
      try await Task.sleep(for: .milliseconds(10))
    }
    let registration = try #require(server.calls(to: "PUT /api/push/activity").first)
    #expect(registration.json["token"] as? String == "0a1b")
    #expect(registration.json["sessionId"] as? String == "s1")
    #expect(registration.json["environment"] as? String == "development")

    await activities.endIdle(client: client)
    for _ in 0..<500 where server.calls(to: "DELETE /api/push/activity").isEmpty {
      try await Task.sleep(for: .milliseconds(10))
    }
    #expect(center.threads.isEmpty)
    #expect(server.calls(to: "DELETE /api/push/activity").first?.parameters["token"] == "0a1b")
  }

  @Test func presentsEachPushedState() throws {
    let states = try JSONDecoder().decode(
      [RunActivityAttributes.ContentState].self,
      from: Data(
        #"""
        [{"phase":"working","tool":"sandbox","action":"exec","purpose":"Check the build"},
         {"phase":"working","tool":"files","action":"read"},
         {"phase":"working","tool":"mcp_call"},
         {"phase":"approval","tool":"execute","purpose":"Deploy"},
         {"phase":"done"}]
        """#.utf8))
    #expect(
      states.map(\.label)
        == ["Check the build", "Reading file", "Working", "Needs your approval", "Done"])
    let attributes = RunActivityAttributes(threadRef: "web:test:1", title: "Deploy")
    #expect(RunActivityAttributes.threadRef(opening: try #require(attributes.url)) == "web:test:1")
    #expect(RunActivityAttributes.threadRef(opening: URL(string: "qm://auth?thread=x")!) == nil)
  }
}
