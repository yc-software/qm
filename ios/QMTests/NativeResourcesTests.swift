import XCTest
import os

@testable import QM

final class NativeResourcesProtocol: URLProtocol, @unchecked Sendable {
  struct State {
    var requests: [URLRequest] = []
    var repeatCursor = false
    var publicLinksUnavailable = false
    var holdsAccessLoad = false
    var heldAccessLoad: NativeResourcesProtocol?
    var bodies: [Data] = []
  }
  static let state = OSAllocatedUnfairLock(initialState: State())
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func startLoading() {
    let payloadData = request.bodyData
    let payload = (try? JSONSerialization.jsonObject(with: payloadData) as? [String: Any]) ?? [:]
    let snapshot = Self.state.withLock { state in
      state.requests.append(request)
      state.bodies.append(payloadData)
      if state.holdsAccessLoad, request.httpMethod == "GET",
        request.url!.path == "/api/shares/deploy/d1"
      {
        state.heldAccessLoad = self
      }
      return state
    }
    if snapshot.heldAccessLoad !== self { respond(snapshot, payload) }
  }
  static func releaseAccessLoad() {
    let (held, snapshot) = state.withLock { state in
      let held = state.heldAccessLoad
      state.heldAccessLoad = nil
      state.holdsAccessLoad = false
      return (held, state)
    }
    held?.respond(snapshot, [:])
  }
  private func respond(_ snapshot: State, _ payload: [String: Any]) {
    let url = request.url!
    let body: String
    var status = 200
    if url.path == "/api/contexts" {
      body =
        #"{"contexts":[{"scopeId":"group:launch","kind":"group","name":"Launch","sessionCount":0}]}"#
    } else if url.path == "/api/sessions" {
      body = #"{"sessions":[]}"#
    } else if url.path == "/api/connectors" {
      body = #"{"providers":{}}"#
    } else if url.path == "/api/keychain/overview" {
      let ask =
        #"{"id":"a1","credentialId":"c1","requesterId":"bob","requesterScopeId":"group:launch","purpose":"Deploy","requestedMode":"once","expiresAt":1800000000000}"#
      body =
        "{\"credentials\":[{\"id\":\"c1\",\"service\":\"vercel\"}],\"connectorCredentials\":[],\"grants\":[],\"asks\":[\(ask)],\"scopeNames\":{\"group:launch\":\"Launch\"}}"
    } else if url.path == "/api/directory/teams" {
      body = #"{"teams":[{"scopeId":"team:t1","name":"Design","memberCount":3}]}"#
    } else if url.path == "/api/shares/deploy/d1" {
      let org =
        payload["scope"] as? String == "org" ? #",{"scope":"org:acme","permission":"read"}"# : ""
      let grantees = "[{\"scope\":\"personal:bob\",\"permission\":\"read\"}\(org)]"
      let view =
        "\"owner\":\"personal:alice\",\"names\":{\"personal:bob\":\"Bob\"},\"grantees\":\(grantees)"
      if request.httpMethod == "GET" {
        body = "{\"public\":false,\"externalSharing\":true,\(view)}"
      } else if snapshot.publicLinksUnavailable {
        status = 409
        body = #"{"error":"public_links_unavailable","message":"Public links are unavailable."}"#
      } else {
        body = "{\"ok\":true,\"public\":\(payload["public"] as? Bool ?? false),\(view)}"
      }
    } else if url.path == "/api/webhooks" {
      let verification = payload["verification"] as? [String: String] ?? [:]
      body =
        "{\"url\":\"https://native-resources.example/hooks/w1\",\"webhook\":{\"id\":\"w1\",\"action\":\"Triage\",\"verification\":{\"scheme\":\"\(verification["scheme"] ?? "")\",\"secret\":\"***\"},\"enabled\":true,\"createdAt\":1000}}"
    } else {
      let cursor = URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems?.first {
        $0.name == "cursor"
      }?.value
      let file =
        #"{"id":"first","name":"Plan.pdf","mimetype":"application/pdf","sizeBytes":40,"direction":"out","createdAt":1000,"openable":true}"#
      let other =
        #"{"id":"second","name":"photo.png","mimetype":"image/png","sizeBytes":80,"direction":"in","createdAt":2000,"openable":true}"#
      body =
        cursor == nil
        ? "{\"owned\":[\(file)],\"nextCursor\":\"page2\"}"
        : "{\"owned\":[\(file)],\"shared\":[\(other)]\(snapshot.repeatCursor ? ",\"nextCursor\":\"page2\"" : "")}"
    }
    let response = HTTPURLResponse(
      url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(body.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }
  override func stopLoading() {}
}

@MainActor
final class NativeResourcesTests: XCTestCase {
  private func bodies() -> [[String: Any]] {
    NativeResourcesProtocol.state.withLock { $0.bodies }.compactMap {
      try? JSONSerialization.jsonObject(with: $0) as? [String: Any]
    }
  }
  private func client() -> APIClient {
    NativeResourcesProtocol.state.withLock { $0 = .init() }
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [NativeResourcesProtocol.self]
    return APIClient(
      baseURL: URL(string: "https://native-resources.example")!, configuration: config)
  }

  func testFilesPaginationKeepsScopeAndDeduplicatesOwnedAndSharedResults() async {
    let client = client()
    let model = WorkspaceFilesModel(client: client, scope: "group:launch")
    await model.load(reset: true)
    await model.loadAll()
    XCTAssertEqual(model.files.map(\.id), ["first", "second"])
    XCTAssertEqual(model.files.map(\.source), ["Made by QM", "Shared with you"])
    XCTAssertEqual(model.files.map(\.facet), ["Documents", "Images"])
    XCTAssertNil(model.nextCursor)
    XCTAssertNil(model.error)
    let requests = NativeResourcesProtocol.state.withLock { $0.requests }
    XCTAssertEqual(requests.count, 2)
    for request in requests {
      XCTAssertEqual(
        URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first {
          $0.name == "scope"
        }?.value, "group:launch")
    }
  }

  func testAddingFilesKeepsGoingPastAFailureAndZipsFolders() async throws {
    let client = client()
    try client.saveSession("files-test")
    defer { client.signOut() }
    let model = WorkspaceFilesModel(client: client, scope: nil)
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(
      UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    try Data("notes".utf8).write(to: folder.appendingPathComponent("notes.txt"))

    await model.add([
      .media(name: "Broken") { throw QMError.message("Unreadable.") }, .file(folder),
    ])

    XCTAssertTrue(model.uploads.isEmpty)
    XCTAssertEqual(model.error, "Added 1 of 2. Couldn’t add “Broken”: Unreadable.")
    let upload = try XCTUnwrap(
      NativeResourcesProtocol.state.withLock { $0.requests }.first {
        $0.url!.path == "/api/files/upload"
      })
    XCTAssertEqual(
      URLComponents(url: upload.url!, resolvingAgainstBaseURL: false)?.queryItems?.first {
        $0.name == "name"
      }?.value, "\(folder.lastPathComponent).zip")
  }

  func testActiveFileFilterSurvivesRefresh() async {
    let model = WorkspaceFilesModel(client: client(), scope: nil)
    model.filtering = true
    await model.load(reset: true)
    XCTAssertEqual(model.files.count, 2)
    await model.load(reset: true)
    XCTAssertEqual(model.files.count, 2)
    XCTAssertNil(model.nextCursor)
    XCTAssertEqual(NativeResourcesProtocol.state.withLock { $0.requests.count }, 4)
  }

  func testFileFilterWaitsForInitialLoad() async {
    let model = WorkspaceFilesModel(client: client(), scope: nil)
    model.loading = true
    let filtering = Task { await model.loadAll() }
    await model.load(reset: true)
    await filtering.value
    XCTAssertEqual(model.files.map(\.id), ["first", "second"])
  }

  func testContextRefreshIncludesPendingSendsAndDropsSettledOnes() async throws {
    let client = client()
    let user = UUID().uuidString
    let account = client.baseURL.absoluteString + user
    defer { DraftStore.removeAccount(account) }
    let conversation = Conversation(
      id: "draft", scopeId: "group:launch", threadRef: "web:draft", surface: "web",
      localOnly: true)
    let drafts = DraftStore(account: account, thread: conversation.threadRef)
    try drafts.write(
      .init(pending: .init(text: "Unsent draft", idempotencyKey: "k"), conversation: conversation))
    let model = ContextsModel(client: client, user: user)
    await model.loadConversations(conversation.scopeId)
    XCTAssertEqual(model.conversations[conversation.scopeId]?.first?.label, "Unsent draft")
    XCTAssertEqual(model.conversations[conversation.scopeId]?.first?.localOnly, true)
    try drafts.write(.init(text: "Unsent draft", conversation: conversation))
    await model.loadConversations(conversation.scopeId)
    XCTAssertEqual(model.conversations[conversation.scopeId], [])
  }

  func testCronTitleEditsDoNotResetCadenceOrChangeLiteralMessages() throws {
    let literal = try JSONDecoder().decode(
      NativeCron.self,
      from: Data(
        #"{"id":"c1","ownerScopeId":"personal:a","owner":"a","title":"Old","message":"Literal text","schedule":{"everyMs":60000,"firstFireAt":1000},"enabled":true}"#
          .utf8))
    let patch = literal.editPatch(title: "New", task: "Changed instructions", calendar: nil)
    XCTAssertEqual(patch["title"] as? String, "New")
    XCTAssertNil(patch["schedule"])
    XCTAssertNil(patch["task"])
    XCTAssertFalse(literal.canEditTask)
    XCTAssertEqual(literal.schedule.label(), "Every minute")
  }

  func testCalendarCronEditsOnlyPatchAChangedSchedule() throws {
    let cron = try JSONDecoder().decode(
      NativeCron.self,
      from: Data(
        #"{"id":"c1","ownerScopeId":"personal:a","owner":"a","action":"Brief","loopId":"l1","schedule":{"cron":"15 * * * *","timezone":"America/Los_Angeles"},"enabled":true}"#
          .utf8))
    XCTAssertTrue(cron.canEditTask)
    XCTAssertEqual(cron.schedule.label(), "Every hour at :15")
    XCTAssertTrue(
      cron.editPatch(title: "", task: "Brief", calendar: ("15 * * * *", "America/Los_Angeles"))
        .isEmpty)
    let moved = cron.editPatch(
      title: "", task: "Brief", calendar: ("0 9 * * 1-5", "America/Los_Angeles"))
    XCTAssertEqual(
      moved["schedule"] as? [String: String],
      ["cron": "0 9 * * 1-5", "timezone": "America/Los_Angeles"])
    XCTAssertEqual(
      NativeCron.Schedule(everyMs: nil, firstFireAt: nil, cron: "0 9 1 * *", timezone: nil).label(),
      "Custom: 0 9 1 * *")
    XCTAssertEqual(
      NativeCron.Schedule(everyMs: 10_800_000, firstFireAt: nil, cron: nil, timezone: nil).label(),
      "Every 3 hours")
  }

  func testWebhookFilterValidationPreservesValuesAndRejectsIncompleteRules() throws {
    let filters = try WebhooksModel.parseFilters("action: opened, closed\nrepository.name: qm\n")
    XCTAssertEqual(filters.count, 2)
    XCTAssertEqual(filters[0]["in"] as? [String], ["opened", "closed"])
    XCTAssertThrowsError(try WebhooksModel.parseFilters("action"))
    XCTAssertThrowsError(try WebhooksModel.parseFilters("action: ,"))
    XCTAssertThrowsError(try WebhooksModel.parseFilters(": value"))
    let json = try WebhooksModel.parseFilters(#"{"path":"a: b","in":["x, y"]}"#)
    XCTAssertEqual(json[0]["in"] as? [String], ["x, y"])
  }

  func testRepeatedFileCursorStopsInsteadOfLooping() async {
    let model = WorkspaceFilesModel(client: client(), scope: nil)
    NativeResourcesProtocol.state.withLock { $0.repeatCursor = true }
    await model.load(reset: true)
    await model.loadAll()
    XCTAssertNotNil(model.error)
    XCTAssertNil(model.nextCursor)
    XCTAssertEqual(NativeResourcesProtocol.state.withLock { $0.requests.count }, 2)
  }

  func testContextsLoadKeepsEachSharedScopeAndItsName() async {
    let model = ContextsModel(client: client())
    await model.load()
    XCTAssertEqual(model.contexts.map(\.scopeId), ["group:launch"])
    XCTAssertEqual(model.contexts.first?.title, "Launch")
    XCTAssertNil(model.error)
  }

  func testAPIComponentsEncodeOnceAndCannotAddAPathOrQuery() {
    let client = client()
    let member = "alice+ops@example.com/team?admin=true#fragment"
    let url = client.url("api/sessions/\(member.apiComponent)")
    XCTAssertNil(url.query)
    XCTAssertNil(url.fragment)
    XCTAssertTrue(url.absoluteString.contains("%2Fteam%3Fadmin=true%23fragment"))
    XCTAssertFalse(url.absoluteString.contains("%252F"))
    XCTAssertEqual(
      client.url("api/sessions").absoluteString, "https://native-resources.example/api/sessions")
  }

  func testKeychainListsARequestWithItsRequesterScopeAndMode() async throws {
    let model = KeychainModel(client: client())
    await model.load()
    let ask = try XCTUnwrap(model.overview?.asks?.first)
    XCTAssertEqual(ask.credentialId, "c1")
    XCTAssertEqual(ask.requesterScopeId, "group:launch")
    XCTAssertEqual(ask.requestedMode, "once")
    XCTAssertEqual(ask.purpose, "Deploy")
    XCTAssertEqual(model.overview?.scopeNames?["group:launch"], "Launch")
    XCTAssertNil(model.error)
  }

  func testPublicAccessFailureRevertsAndSuccessSendsOnlyThePublicFlag() async throws {
    let app = try JSONDecoder().decode(
      NativeApp.self,
      from: Data(
        #"{"id":"d1","ownerScopeId":"personal:alice","embedAncestors":["https://a.example"]}"#.utf8)
    )
    XCTAssertEqual(app.embedAncestors, ["https://a.example"])
    let model = AppPermissionsModel(client: client(), app: app)
    await model.load()
    XCTAssertFalse(model.isPublic)
    XCTAssertTrue(model.externalSharing)
    XCTAssertEqual(model.grants.map(\.scope), ["personal:bob"])
    NativeResourcesProtocol.state.withLock { $0.publicLinksUnavailable = true }

    await model.setGeneral(.isPublic)

    XCTAssertFalse(model.isPublic)
    XCTAssertEqual(model.error, "Public links are unavailable.")
    XCTAssertFalse(model.busy)
    NativeResourcesProtocol.state.withLock { $0.publicLinksUnavailable = false }

    await model.setGeneral(.isPublic)

    XCTAssertTrue(model.isPublic)
    XCTAssertNil(model.error)
    let body = try XCTUnwrap(bodies().last)
    XCTAssertEqual(body["public"] as? Bool, true)
    XCTAssertEqual(body.keys.sorted(), ["public"])
    await model.setGeneral(.isPublic)
    XCTAssertEqual(bodies().count, 2)
  }

  func testARefreshThatStartedBeforeASaveDoesNotOverwriteIt() async throws {
    let app = try JSONDecoder().decode(
      NativeApp.self, from: Data(#"{"id":"d1","ownerScopeId":"personal:alice"}"#.utf8))
    let model = AppPermissionsModel(client: client(), app: app)
    await model.load()
    NativeResourcesProtocol.state.withLock { $0.holdsAccessLoad = true }
    let refresh = Task { await model.load() }
    try await eventually { NativeResourcesProtocol.state.withLock { $0.heldAccessLoad != nil } }

    await model.setGeneral(.isPublic)
    XCTAssertTrue(model.isPublic)
    NativeResourcesProtocol.releaseAccessLoad()
    await refresh.value

    XCTAssertTrue(model.isPublic)
    XCTAssertFalse(model.loading)
    XCTAssertNil(model.error)
  }

  func testSharingWithTheOrgUsesServerScopesAndNames() async throws {
    let app = try JSONDecoder().decode(
      NativeApp.self, from: Data(#"{"id":"d1","ownerScopeId":"personal:alice"}"#.utf8))
    let model = AppPermissionsModel(client: client(), app: app)
    model.orgName = "Acme"
    await model.load()
    XCTAssertEqual(model.label("personal:bob"), "Bob")
    XCTAssertEqual(model.general, .restricted)
    let people = try JSONDecoder().decode(
      DirectoryMatches.self,
      from: Data(
        #"{"matches":[{"principalId":"bob@acme.test","scopeId":"personal:bob","displayName":"Bob","type":"internal"},{"principalId":"cy@acme.test","scopeId":"personal:u-cy","displayName":"Cy","type":"internal"}]}"#
          .utf8)
    ).matches
    XCTAssertEqual(
      model.candidates(people: people, query: "e").map(\.scopeId), ["team:t1", "personal:u-cy"])
    XCTAssertNil(model.emailInvite("bob@acme.test", people: people))
    XCTAssertEqual(model.emailInvite("Dee@Out.test ", people: people)?.email, "dee@out.test")

    await model.setGeneral(.org)

    XCTAssertEqual(try XCTUnwrap(bodies().last)["scope"] as? String, "org")
    XCTAssertEqual(model.general, .org)
    XCTAssertEqual(model.label("org:acme"), "Acme")
    XCTAssertEqual(model.listedGrants.map(\.scope), ["personal:bob"])
  }

  func testEmbeddingSitesAreTrimmedAndDeduplicatedInTheOrderTyped() {
    XCTAssertEqual(
      NativeApp.parseEmbedAncestors(
        "https://tools.example.com\n\n  https://*.example.com  \nhttps://tools.example.com\n"),
      ["https://tools.example.com", "https://*.example.com"])
    XCTAssertEqual(NativeApp.parseEmbedAncestors("\n \n"), [])
    XCTAssertEqual(
      NativeApp.parseEmbedAncestors("http://example.com/app"), ["http://example.com/app"])
  }

  func testWebhookCreationOffersAndSendsTheTokenSchemeWithATitle() async throws {
    XCTAssertTrue(WebhooksModel.verificationSchemes.contains { $0.id == "token" })
    let model = WebhooksModel(client: client())
    let result = await model.create(
      title: "Triage", action: "Triage", scheme: "token", secret: "", filters: "")
    XCTAssertNotNil(result)
    let body = try XCTUnwrap(bodies().last)
    XCTAssertEqual((body["verification"] as? [String: String])?["scheme"], "token")
    XCTAssertEqual(body["title"] as? String, "Triage")
  }

  func testFilesSortIntoTheWebsFacetsAndRecencyShelves() throws {
    let now = Date().timeIntervalSince1970 * 1000
    let files = try [
      ("data.csv", "text/csv", 0), ("app.ts", "video/mp2t", 1), ("song.mp3", "audio/mpeg", 2),
      ("notes.md", "", 9), ("deck.pptx", "application/octet-stream", 9),
      ("a.zip", "application/zip", 9),
    ].map { name, mime, days in
      try JSONDecoder().decode(
        WorkspaceFile.self,
        from: Data(
          #"{"id":"\#(name)","name":"\#(name)","mimetype":"\#(mime)","sizeBytes":1,"direction":"in","createdAt":\#(now - Double(days) * 86_400_000),"openable":true}"#
            .utf8))
    }
    XCTAssertEqual(
      files.map(\.facet), ["Data", "Code", "Audio & video", "Documents", "Documents", "Other"])
    XCTAssertEqual(
      WorkspaceFile.shelves(files).map { "\($0.0) \($0.1.count)" },
      ["Today 1", "Yesterday 1", "Previous 7 days 1", "Previous 30 days 3"])
  }

  func testAppsListNewestFirstWithTheWebsStatusAndOwnerLabels() throws {
    let apps = try JSONDecoder().decode(
      NativeAppList.self,
      from: Data(
        #"{"apps":[{"id":"old","name":"Alpha","status":"stopped","ownerScopeId":"org:o","versions":[{"version":1,"createdAt":1}]},{"id":"new","name":"Beta","status":"running","currentVersion":3,"appliedVersion":2,"ownerScopeId":"personal:ada","ownerName":"Ada","createdBy":"ada","ownedByCreator":true,"versions":[{"version":2,"createdAt":5},{"version":3,"createdAt":9}]}]}"#
          .utf8)
    ).apps.sorted(by: NativeApp.newestFirst)
    XCTAssertEqual(apps.map(\.id), ["new", "old"])
    XCTAssertEqual(apps.map(\.statusLabel), ["Deploying", "Stopped"])
    XCTAssertEqual(apps.map { $0.ownerLabel(user: "ada") }, ["Owned by you", "Organization"])
    XCTAssertEqual(apps[0].ownerLabel(user: "bo"), "Owned by Ada")
    XCTAssertEqual(apps.map { $0.matches("ada") }, [true, false])
  }
}
