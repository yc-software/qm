import XCTest

@testable import QM

@MainActor
final class NativeKeychainSkillsTests: XCTestCase {
  private func decode<T: Decodable>(_ json: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
  }

  func testConnectorCredentialsFoldIntoTheirAccountAndOnlyLiveGrantsCount() throws {
    let connectors: NativeConnectors = try decode(
      #"{"providers":{"google":{"connected":true,"hosts":[{"host":"gmail.googleapis.com"},{"host":"www.googleapis.com"}]},"acme":{"available":true,"mcpLabel":"Acme CRM","hosts":[{"host":"acme.example"}]}}}"#
    )
    let overview: NativeKeychainOverview = try decode(
      #"{"credentials":[{"id":"c1","service":"vercel","fields":[{"envKey":"A"},{"envKey":"B"}],"expiresAt":1000},{"id":"c2","service":"stripe","envKey":"STRIPE_KEY"}],"connectorCredentials":[{"credentialId":"g1","host":"gmail.googleapis.com","accountType":"work"},{"credentialId":"g2","host":"www.googleapis.com","accountType":"default"}],"grants":[{"id":"r1","credentialId":"g1","audienceScopeId":"channel:C1","mode":"standing","purpose":"Mail","status":"active"},{"id":"r2","credentialId":"c1","audienceScopeId":"org:x","mode":"once","purpose":"Deploy","status":"active"},{"id":"r3","credentialId":"c2","audienceScopeId":"team:T1","mode":"once","purpose":"Bill","status":"active","expiresAt":1000}],"asks":[],"scopeNames":{}}"#
    )
    let items = NativeKeychainItem.items(
      providers: connectors.providers, overview: overview, at: 2000)
    XCTAssertEqual(items.map(\.name), ["vercel", "Google Workspace", "stripe", "Acme CRM"])
    XCTAssertEqual(items.map(\.code), ["A +1", "", "STRIPE_KEY", ""])
    XCTAssertEqual(items[0].warning, "Expired \(NativeKeychainItem.date(1000))")
    XCTAssertEqual(items[1].access.map(\.audience), ["a Slack channel (C1)"])
    XCTAssertEqual(items[1].access.map(\.terms), ["gmail.googleapis.com · work"])
    XCTAssertEqual(items.map(\.access.count), [0, 1, 0, 0])
    XCTAssertEqual(items.map(\.hasPage), [true, true, true, false])
  }

  func testSkillsShelveByPlaceWithWebLabels() throws {
    let list: NativeSkillList = try decode(
      #"{"skills":[{"id":"1","name":"deploy","description":"Ship","scope":"org","scopeId":"org:acme"},{"id":"2","name":"deploy","description":"Mine","scope":"personal","scopeId":"personal:alice","createdBy":"alice.smith@x.example"},{"id":"3","name":"triage","description":"Sort","scope":"channel","scopeId":"channel:C9"}]}"#
    )
    let places = NativeSkillPlaces(
      personalScope: "personal:alice", orgName: "Acme", contexts: [], personas: [:])
    XCTAssertEqual(places.shelves(list.skills).map(\.label), ["Yours", "Shared channel", "Acme"])
    XCTAssertEqual(
      list.skills.map(places.audience),
      ["Everyone at Acme", "Only you", "Everyone in Shared channel"])
    XCTAssertEqual(list.skills[1].author, "Alice Smith")
    XCTAssertEqual(list.skills.filter { $0.matches("/dep") }.map(\.id), ["1", "2"])
  }

  func testABotSkillStartsAChatAsThatBotWithTheSkillTyped() async throws {
    let server = NativeRouteProtocol.Server()
    let model = SkillsModel(
      client: server.client([
        "POST /api/sessions": [
          .init(
            body: #"{"session":{"id":"s1","scopeId":"personal:alice","threadRef":"web:alice:s1"}}"#)
        ],
        "PUT /api/sessions/s1/persona": [.init(body: #"{"ok":true}"#)],
      ]), personalScope: "personal:alice")
    let skill: NativeSkill = try decode(
      #"{"id":"9","name":"digest","description":"Sum","scope":"persona","scopeId":"persona:b1"}"#)
    XCTAssertTrue(skill.usableInChat)

    let started = await model.use(skill, user: "alice")
    let chat = try XCTUnwrap(started)
    defer { DraftStore.removeAccount(model.client.baseURL.absoluteString + "alice") }

    XCTAssertEqual(chat.conversation.id, "s1")
    XCTAssertEqual(chat.draft, "/digest ")
    XCTAssertEqual(server.calls.first?.json["scopeId"] as? String, "personal:alice")
    XCTAssertEqual(server.calls.last?.json["personaId"] as? String, "b1")
  }
}
