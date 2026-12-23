import SwiftUI
import XCTest

@testable import QM

@MainActor
final class ConversationReadTests: XCTestCase {
  private let row =
    #""id":"a","scopeId":"personal:test","threadRef":"web:test:a","surface":"web","canContinue":true"#
  private let patch = "POST /api/sessions/a?"

  func testAReplyIsReadOnlyOnceItHasBeenOnScreen() async throws {
    let server = NativeRouteProtocol.Server()
    let suite = "conversation-read-\(server.host)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let model = AppModel(
      defaults: defaults, configuredURL: "https://\(server.host)",
      configuration: server.configuration)
    let client = try XCTUnwrap(model.client)
    try client.saveSession("token")
    defer { model.signOut() }
    server.reply("GET /me", #"{"user":"test"}"#)
    server.reply("GET /api/contexts", #"{"contexts":[]}"#)
    server.reply("GET /api/sessions?", #"{"sessions":[{\#(row),"unread":true}]}"#)
    server.reply("GET /api/runs/active", #"{"runId":null}"#)
    server.reply(
      "GET /api/sessions/a",
      #"{"items":[{"kind":"AgentMessage","seq":1,"createdAt":1,"text":"Done","body":{}}],"session":{\#(row)}}"#
    )
    server.reply("GET /api/sessions/a/approvals", #"{"approvals":[]}"#)
    server.reply(patch, #"{"session":{\#(row)}}"#)
    await model.load()
    let conversation = try XCTUnwrap(model.conversations.first)
    let chat = ChatModel(
      conversation: conversation, client: client, user: "test", knownSession: true)
    func screen(listOpen: Bool) -> AnyView {
      AnyView(
        NavigationStack { ChatView(model: chat) }
          .environment(model).environment(\.scenePhase, .active)
          .environment(\.conversationDrawerOpen, listOpen))
    }

    let controller = UIHostingController(rootView: screen(listOpen: true))
    try await hosting(controller) { _ in
      try await eventually { chat.latestEntry == 1 }
      try await Task.sleep(for: .milliseconds(500))
      XCTAssertEqual(self.patches(server), [])
      XCTAssertEqual(model.conversations.first?.unread, true)

      controller.rootView = screen(listOpen: false)
      try await eventually { !self.patches(server).isEmpty }
      XCTAssertEqual(self.patches(server), [["unread": false]])
      XCTAssertEqual(model.conversations.first?.unread, false)
    }
  }

  private func patches(_ server: NativeRouteProtocol.Server) -> [[String: Bool]] {
    server.calls.filter { $0.exact == patch }.compactMap {
      try? JSONSerialization.jsonObject(with: $0.body) as? [String: Bool]
    }
  }
}
