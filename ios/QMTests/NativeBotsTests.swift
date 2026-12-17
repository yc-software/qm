import XCTest

@testable import QM

@MainActor
final class NativeBotsTests: XCTestCase {
  private let server = NativeRouteProtocol.Server()
  private let list = NativeRouteProtocol.Reply(
    body: #"""
      {"personas":[
        {"id":"b","name":"Scout","description":"","instructions":"","role":"read"},
        {"id":"a w","name":"Analyst","description":"Reads","instructions":"Be brief",
         "role":"write","icon":{"kind":"emoji","value":"📊"},
         "crons":[{"id":"c","title":" ","action":"Digest"}]}
      ]}
      """#)

  private func model() -> BotsModel {
    BotsModel(
      client: server.client([
        "GET /api/personas": [list, list],
        "POST /api/sessions": [
          .init(body: #"{"session":{"id":"s 1","scopeId":"personal:alice","threadRef":"web:s1"}}"#)
        ],
        "PUT /api/sessions/s 1/persona": [.init(body: #"{"persona":{}}"#)],
        "PATCH /api/personas/a w": [.init(body: #"{"persona":{}}"#)],
      ]), user: "alice")
  }

  func testLoadSortsBotsAndReadsRolesIconsAndCrons() async {
    let model = model()
    await model.load()
    XCTAssertNil(model.error)
    XCTAssertEqual(model.bots.map(\.name), ["Analyst", "Scout"])
    XCTAssertEqual(model.bots.map(\.roleLabel), ["Can edit", "Can chat"])
    XCTAssertEqual(model.bots.map(\.canEdit), [true, false])
    XCTAssertEqual(model.bots[0].icon?.value, "📊")
    XCTAssertEqual(model.bots[0].crons?.map(\.label), ["Digest"])
  }

  func testChatStartsAPersonalSessionWearingTheBot() async {
    let model = model()
    await model.load()
    let session = await model.startChat(with: model.bots[0])
    XCTAssertEqual(session?.id, "s 1")
    XCTAssertEqual(
      server.calls.dropFirst().map(\.route),
      ["POST /api/sessions", "PUT /api/sessions/s 1/persona"])
    XCTAssertEqual(server.calls[1].json["scopeId"] as? String, "personal:alice")
    XCTAssertEqual(server.calls[2].json["personaId"] as? String, "a w")
  }

  func testSavePatchesDescriptionAndInstructionsThenReloads() async {
    let model = model()
    await model.load()
    let saved = await model.save(model.bots[0], description: "New", instructions: "Steps")
    XCTAssertTrue(saved)
    XCTAssertEqual(server.calls.last?.route, "GET /api/personas")
    let patch = server.calls[1]
    XCTAssertEqual(patch.route, "PATCH /api/personas/a w")
    XCTAssertEqual(patch.json["description"] as? String, "New")
    XCTAssertEqual(patch.json["instructions"] as? String, "Steps")
  }
}
