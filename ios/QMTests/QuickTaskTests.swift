import XCTest

@testable import QM

@MainActor
final class QuickTaskTests: XCTestCase {
  func testSendStartsANewPersonalConversationAndReturnsWithoutWaiting() async throws {
    let server = NativeRouteProtocol.Server()
    server.reply("GET /me", #"{"user":"alice"}"#)
    server.reply("POST /api/turn", #"{"runId":"run-1","status":"running"}"#)
    let client = server.client()

    let sent = try await QuickTask.send(
      "  Book a table for four  \n", client: client, idempotencyKey: "key-1",
      timezone: "America/Los_Angeles")

    XCTAssertEqual(sent.runID, "run-1")
    let call = try XCTUnwrap(server.calls(to: "POST /api/turn").first)
    let body = call.json
    XCTAssertEqual(body["text"] as? String, "Book a table for four")
    XCTAssertEqual(body["threadRef"] as? String, "web:alice:\(sent.conversationID)")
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
    XCTAssertNotEqual(first.conversationID, second.conversationID)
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
