import XCTest

@testable import QM

extension NativeRouteProtocol.Call {
  fileprivate var args: [String: Any] { json["args"] as? [String: Any] ?? [:] }
}

@MainActor
final class NativeInboxTests: XCTestCase {
  nonisolated private static let item =
    #"{"id":"i1","loopId":"l1","state":"processed","source":"gmail","sourcePayload":{"title":"Review this","from":"test@example.com"},"proposal":{"data":{"body":"Server draft","to":["test@example.com"]},"by":"agent","at":123},"thread":[],"updatedAt":123}"#
  private static func item(_ id: String, state: String = "held", triage: String = "{}") -> String {
    #"{"id":"\#(id)","loopId":"l1","state":"\#(state)","source":"gmail","sourcePayload":{"title":"Item \#(id)"},"thread":[],"updatedAt":1,"triage":\#(triage)}"#
  }
  private let server = NativeRouteProtocol.Server(
    fallback: .init(body: "{\"item\":" + NativeInboxTests.item + "}"))
  private let action = "POST /api/loops/l1/items/i1/action"
  private let detail = "GET /api/loops/l1/items/i1"
  func client() -> APIClient { server.client() }
  func model() throws -> InboxDetailModel {
    let item = try JSONDecoder().decode(
      NativeInboxItem.self, from: Data(Self.item.utf8))
    return InboxDetailModel(client: client(), user: "test", item: item)
  }
  func testSlackItemsShowNamesInsteadOfWireTokensAndMailIsLeftAsWritten() throws {
    let text = #"<@U1|ada> shared <https://docs.example/plan|the plan>"#
    let payloads = try ["slack", "gmail"].map { source in
      try JSONDecoder().decode(
        NativeInboxItem.Payload.self, from: Data(#"{"source":"\#(source)"}"#.utf8))
    }
    XCTAssertEqual(payloads.map { $0.readable(text) }, ["@ada shared the plan", text])
  }

  func testGroupHeadOpenedOutsideTheInboxArchivesItsGroupAndAMemberDoesNot() async throws {
    let grouped = #"{"groupId":"i1"}"#
    for (id, group) in [("i1", true), ("i2", false)] {
      let json = Self.item(id, triage: grouped)
      let item = try JSONDecoder().decode(NativeInboxItem.self, from: Data(json.utf8))
      let route = "POST /api/loops/l1/items/\(id)/action"
      server.reply("GET /api/loops/l1/items/\(id)", #"{"item":\#(json)}"#)
      server.reply(
        route, #"{"item":\#(Self.item(id, state: "dismissed", triage: grouped))}"#)
      let model = InboxDetailModel(client: client(), user: "test", item: item)
      defer { DraftStore.removeAccount(model.client.baseURL.absoluteString + "test") }
      await model.load()
      XCTAssertEqual(model.item.leadsGroup, group)

      let archived = await model.archive()

      XCTAssertTrue(archived)
      let call = try XCTUnwrap(server.calls(to: route).last)
      XCTAssertEqual(call.json["kind"] as? String, "dismiss")
      XCTAssertEqual(call.args["group"] as? Bool, group ? true : nil)
      XCTAssertFalse(model.item.leadsGroup)
    }
  }
  func testOnlyAnExplicitRefreshRePullsTheOriginal() async throws {
    let model = try model()
    defer { DraftStore.removeAccount(model.client.baseURL.absoluteString + "test") }
    await model.load()
    XCTAssertNil(server.calls(to: detail).last?.parameters["refreshSource"])

    await model.load(refreshSource: true)

    XCTAssertEqual(server.calls(to: detail).last?.parameters["refreshSource"], "1")
    XCTAssertEqual(server.calls(to: detail).count, 2)
  }
  func testPriorityChangeOnADeletedItemSurfacesTheServerError() async throws {
    let model = try model()
    defer { DraftStore.removeAccount(model.client.baseURL.absoluteString + "test") }
    await model.load()
    let gone = #"{"error":"not_found","message":"no such ledger item"}"#
    server.reply(action, status: 404, gone)
    server.reply(detail, status: 404, gone)

    let changed = await model.action("prioritize", args: ["priority": "low"])

    XCTAssertFalse(changed)
    XCTAssertEqual(model.error, "no such ledger item")
    XCTAssertEqual(server.calls(to: detail).count, 1)
  }
  func testInboxDraftSurvivesReopeningWithOriginalProposalVersion() async throws {
    let first = try model()
    let account = first.client.baseURL.absoluteString + "test"
    defer { DraftStore.removeAccount(account) }
    await first.load()
    first.text = "My unsaved reply"
    first.to = "review@example.com"
    first.persistDraft()
    let reopened = InboxDetailModel(client: first.client, user: "test", item: first.item)
    await reopened.load()
    XCTAssertEqual(reopened.text, "My unsaved reply")
    XCTAssertEqual(reopened.to, "review@example.com")
    XCTAssertEqual(reopened.proposalAt, 123)
    XCTAssertTrue(reopened.dirty)
    XCTAssertTrue(DraftStore.conversations(account).isEmpty)
    await reopened.discardDraft()
    XCTAssertEqual(reopened.text, "Server draft")
    XCTAssertNil(reopened.drafts.read().inbox)
  }
  func testFollowupSurvivesReopeningAndReplyDiscard() async throws {
    let first = try model()
    defer { DraftStore.removeAccount(first.client.baseURL.absoluteString + "test") }
    await first.load()
    first.followup = "Check the proposed delivery date"
    first.persistDraft()
    let reopened = InboxDetailModel(client: first.client, user: "test", item: first.item)
    await reopened.load()
    XCTAssertEqual(reopened.followup, "Check the proposed delivery date")
    XCTAssertFalse(reopened.dirty)
    reopened.text = "Unsent reply"
    await reopened.discardDraft()
    XCTAssertEqual(reopened.drafts.read().text, "Check the proposed delivery date")
    reopened.followup = ""
    reopened.persistDraft()
    XCTAssertEqual(reopened.drafts.read().text, "")
  }
  func testSignOutPreventsLateInboxAndConversationDraftWrites() async throws {
    let inbox = try model()
    let account = inbox.client.baseURL.absoluteString + "test"
    defer { DraftStore.removeAccount(account) }
    let chat = DraftStore(account: account, thread: "chat")
    await inbox.load()
    inbox.text = "Private reply"
    inbox.persistDraft()
    DraftStore.removeAccount(account)
    inbox.persistDraft()
    XCTAssertThrowsError(try chat.write(.init(text: "Late private chat")))
    XCTAssertNil(inbox.drafts.read().inbox)
    let signedInAgain = DraftStore(account: account, thread: "chat")
    try signedInAgain.write(.init(text: "New session"))
    XCTAssertEqual(signedInAgain.read().text, "New session")
  }
  func testInboundDraftRequestUsesFollowupEndpoint() async throws {
    let inbox = try model()
    defer { DraftStore.removeAccount(inbox.client.baseURL.absoluteString + "test") }
    await inbox.load()
    let success = await inbox.requestDraft()
    XCTAssertTrue(success)
    XCTAssertEqual(
      server.calls.last?.url.path, "/api/loops/l1/items/i1/followup")
  }
  func testSentChatUsesMetadataHeadersOnlyWhenProposalDoesNotSpecifyThem() async throws {
    let inbox = try model()
    defer { DraftStore.removeAccount(inbox.client.baseURL.absoluteString + "test") }
    let data = Data(
      #"{"id":"sent","loopId":"l1","state":"processed","source":"gmail","sourcePayload":{"sentChat":true,"gmail":{"to":["recipient@example.com"],"cc":["copy@example.com"],"subject":"Original subject"}},"proposal":{"data":{"body":""},"by":"human","at":99},"thread":[],"updatedAt":99}"#
        .utf8)
    let item = try JSONDecoder().decode(NativeInboxItem.self, from: data)
    let detail = NativeInboxDetail(item: item, outputs: nil)
    inbox.accept(detail)
    XCTAssertEqual(inbox.to, "recipient@example.com")
    XCTAssertEqual(inbox.cc, "copy@example.com")
    XCTAssertEqual(inbox.subject, "Original subject")
    let cleared = String(data: data, encoding: .utf8)!.replacingOccurrences(
      of: #""data":{"body":""}"#, with: #""data":{"body":"","to":[],"cc":[],"subject":""}"#)
    inbox.accept(
      .init(
        item: try JSONDecoder().decode(NativeInboxItem.self, from: Data(cleared.utf8)), outputs: nil
      ))
    XCTAssertEqual(inbox.to, "")
    XCTAssertEqual(inbox.cc, "")
    XCTAssertEqual(inbox.subject, "")
  }
}
