import XCTest

@testable import QM

@MainActor
final class QuickTaskTests: XCTestCase {
  func testShortcutsNeedAnAgreementForTheSelectedWorkspace() throws {
    let suite = "quick-task-\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let workspace = try XCTUnwrap(URL(string: "https://agreed.example.com"))
    defaults.set(workspace.absoluteString, forKey: "workspaceOrigin")
    defaults.set(workspace.absoluteString, forKey: "aiDataSharingWorkspace")
    XCTAssertThrowsError(try QuickTask.authorizedAccount(defaults: defaults))
    var consent = AIConsent()
    consent[try XCTUnwrap(URL(string: "https://another.example.com"))] = true
    defaults.set(consent.rawValue, forKey: AIConsent.key)
    XCTAssertThrowsError(try QuickTask.authorizedAccount(defaults: defaults))
    consent[workspace] = true
    defaults.set(consent.rawValue, forKey: AIConsent.key)
    XCTAssertEqual(try QuickTask.authorizedAccount(defaults: defaults).origin, workspace)
    let second = workspace.absoluteString + "#second"
    defaults.set(second, forKey: "workspaceAccount")
    XCTAssertEqual(try QuickTask.authorizedAccount(defaults: defaults).id, second)
    consent[workspace] = false
    defaults.set(consent.rawValue, forKey: AIConsent.key)
    XCTAssertThrowsError(try QuickTask.authorizedAccount(defaults: defaults))
    XCTAssertEqual(consent.rawValue, "https://another.example.com")
  }

  func testAShortcutCallEndsWhenTheAgreementIsWithdrawnOrTheAccountChanges() async throws {
    let defaults = UserDefaults.standard
    let keys = ["workspaceOrigin", "workspaceAccount", AIConsent.key]
    let saved = keys.map { ($0, defaults.object(forKey: $0)) }
    defer { for (key, value) in saved { defaults.set(value, forKey: key) } }
    let model = AppModel(
      defaults: UserDefaults(suiteName: UUID().uuidString)!,
      configuredURL: "https://current.example")
    let client = try XCTUnwrap(model.client)
    defaults.set(client.baseURL.absoluteString, forKey: "workspaceOrigin")
    defaults.removeObject(forKey: "workspaceAccount")
    let session = VoiceShortcutSession.shared
    func startCall() throws {
      defaults.set(client.baseURL.absoluteString, forKey: AIConsent.key)
      session.hold(
        NativeVoiceModel(client: client, conversation: nil),
        for: try QuickTask.authorizedAccount())
      XCTAssertNotNil(session.call)
    }

    try startCall()
    defaults.set("", forKey: AIConsent.key)
    try await eventually { session.call == nil }

    try startCall()
    try model.selectWorkspace("https://next.example")
    XCTAssertNil(session.call)

    try startCall()
    model.signOut()
    XCTAssertNil(session.call)
  }

  func testBothShortcutsRefuseToRunBeforeTheAgreement() async {
    let defaults = UserDefaults.standard
    let saved = ["workspaceOrigin", AIConsent.key].map { ($0, defaults.object(forKey: $0)) }
    defer { for (key, value) in saved { defaults.set(value, forKey: key) } }
    defaults.set("https://unagreed.example.com", forKey: "workspaceOrigin")
    defaults.removeObject(forKey: AIConsent.key)
    let send = SendTaskToQMIntent()
    send.task = "Book a table"
    for run in [
      { _ = try await send.perform() }, { _ = try await StartQMLiveCallIntent().perform() },
    ]
      as [@MainActor () async throws -> Void]
    {
      do {
        try await run()
        XCTFail("Expected the shortcut to refuse")
      } catch {
        XCTAssertEqual(
          (error as? QuickTaskFailure)?.message, "Open QM and agree to AI data sharing first.")
      }
    }
    XCTAssertNil(VoiceShortcutSession.shared.call)
  }

  func testSendStartsANewPersonalConversationAndReturnsWithoutWaiting() async throws {
    let server = NativeRouteProtocol.Server()
    server.reply("GET /me", #"{"user":"alice"}"#)
    server.reply("POST /api/turn", #"{"runId":"run-1","status":"running"}"#)
    let client = server.client()

    let sent = try await QuickTask.send(
      "  Book a table for four  \n", client: client, idempotencyKey: "key-1",
      timezone: "America/Los_Angeles")

    let call = try XCTUnwrap(server.calls(to: "POST /api/turn").first)
    let body = call.json
    XCTAssertEqual(body["text"] as? String, "Book a table for four")
    XCTAssertEqual(body["threadRef"] as? String, sent.threadRef)
    XCTAssertEqual(sent.threadRef, "web:alice:\(sent.id)")
    XCTAssertEqual(body["scopeId"] as? String, "personal:alice")
    XCTAssertEqual(body["idempotencyKey"] as? String, "key-1")
    XCTAssertEqual(body["midTurn"] as? String, "queue")
    XCTAssertEqual(body["timezone"] as? String, "America/Los_Angeles")
  }

  func testEachSendUsesAFreshConversation() async throws {
    let server = NativeRouteProtocol.Server()
    server.state.withLock {
      $0.responder = { call in
        call.route == "GET /me"
          ? .init(body: #"{"user":"alice"}"#) : .init(body: #"{"runId":"run","status":"running"}"#)
      }
    }
    let client = server.client()
    let first = try await QuickTask.send("one", client: client)
    let second = try await QuickTask.send("two", client: client)
    XCTAssertNotEqual(first.id, second.id)
  }

  func testBlankTaskIsRejectedWithoutContactingTheServer() async {
    let server = NativeRouteProtocol.Server()
    let client = server.client()
    do {
      _ = try await QuickTask.send(" \n ", client: client)
      XCTFail("Expected a blank task to be rejected")
    } catch {
      XCTAssertEqual(error.localizedDescription, "Say or type a task for QM.")
    }
    XCTAssertTrue(server.calls.isEmpty)
  }

  func testRefusedTurnSurfacesTheServerReason() async {
    let server = NativeRouteProtocol.Server()
    server.reply("GET /me", #"{"user":"alice"}"#)
    server.reply("POST /api/turn", #"{"status":"refused","reason":"Over the daily limit."}"#)
    do {
      _ = try await QuickTask.send("Do it", client: server.client())
      XCTFail("Expected the refusal to surface")
    } catch {
      XCTAssertEqual(error.localizedDescription, "Over the daily limit.")
    }
  }
}
