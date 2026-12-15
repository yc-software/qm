import XCTest

@testable import QM

@MainActor
final class QuickTaskTests: XCTestCase {
  func testLiveCallShortcutRequiresConsentForTheSelectedWorkspace() throws {
    let suite = "voice-shortcut-\(UUID().uuidString)"
    let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
    defer { defaults.removePersistentDomain(forName: suite) }
    let workspace = try XCTUnwrap(URL(string: "https://voice.example.com"))
    defaults.set(workspace.absoluteString, forKey: "workspaceOrigin")
    XCTAssertThrowsError(try VoiceShortcutSession.authorizedWorkspace(defaults: defaults))
    defaults.set("https://another.example.com", forKey: AIConsent.key)
    XCTAssertThrowsError(try VoiceShortcutSession.authorizedWorkspace(defaults: defaults))
    defaults.set(workspace.absoluteString, forKey: AIConsent.key)
    XCTAssertEqual(try VoiceShortcutSession.authorizedWorkspace(defaults: defaults), workspace)
  }

  func testLiveCallShortcutDoesNotOpenQM() {
    XCTAssertFalse(StartQMLiveCallIntent.openAppWhenRun)
  }

  func testTypedTaskCreatesOnlyALocalDraftForTheSelectedAccount() throws {
    let workspace = try XCTUnwrap(URL(string: "https://quick-task-\(UUID()).example"))
    let account = workspace.absoluteString + "alice"
    defer { DraftStore.removeAccount(account) }

    let conversation = try QuickTask.saveDraft(
      "  Keep this unsent  ", workspace: workspace, user: "alice")
    let record = DraftStore(account: account, thread: conversation.threadRef).read()
    XCTAssertEqual(record.text, "Keep this unsent")
    XCTAssertNil(record.pending)
    XCTAssertEqual(DraftStore.conversations(account).map(\.id), [conversation.id])
    XCTAssertTrue(DraftStore.conversations(workspace.absoluteString + "bob").isEmpty)
    XCTAssertThrowsError(try QuickTask.saveDraft(" ", workspace: workspace, user: "alice"))
    XCTAssertEqual(DraftStore.conversations(account).count, 1)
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
