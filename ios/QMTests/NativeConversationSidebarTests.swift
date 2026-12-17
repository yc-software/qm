import XCTest

@testable import QM

@MainActor
final class NativeConversationSidebarTests: XCTestCase {
  func testPinnedRowsAppearOnceAndSectionNamesComeFromContexts() {
    let context = WorkspaceContext(
      scopeId: "group:billing", kind: "group", name: "mpdm-alex--sam-1", isPrivate: nil,
      sessionCount: 3)
    let personal = WorkspaceContext(
      scopeId: "personal:sample", kind: "personal", name: nil, isPrivate: nil, sessionCount: 0)
    let conversations = [
      Conversation(id: "pinned", scopeId: context.scopeId, threadRef: "web:pinned", pinned: true),
      Conversation(id: "first", scopeId: context.scopeId, threadRef: "web:first"),
      Conversation(id: "team", scopeId: "team:work", threadRef: "web:team"),
      Conversation(id: "second", scopeId: context.scopeId, threadRef: "web:second"),
    ]
    let sections = NativeConversationSection.grouped(
      conversations, contexts: [context.scopeId: context, personal.scopeId: personal])
    XCTAssertEqual(sections.map(\.title), ["Pinned", "Alex, Sam", nil, "Personal"])
    XCTAssertEqual(
      sections.map { $0.conversations.map(\.id) }, [["pinned"], ["first", "second"], ["team"], []]
    )
  }

  func testConversationsWaitingOnYouLeadTheListOnce() {
    var waiting = Conversation(id: "w", scopeId: "team:work", threadRef: "web:w")
    waiting.subagents = .init(running: 1, waiting: 1)
    waiting.pinned = true
    var mentioned = Conversation(id: "m", scopeId: "team:work", threadRef: "web:m")
    mentioned.unread = true
    mentioned.mentions = 1
    var pinned = Conversation(id: "p", scopeId: "team:work", threadRef: "web:p")
    pinned.pinned = true
    let other = Conversation(id: "o", scopeId: "team:work", threadRef: "web:o")
    let sections = NativeConversationSection.grouped(
      [other, pinned, mentioned, waiting], contexts: [:])
    XCTAssertEqual(sections.map(\.title), ["Now", "Pinned", "Recent"])
    XCTAssertEqual(sections.map { $0.conversations.map(\.id) }, [["m", "w"], ["p"], ["o"]])
  }

  func testContextFailureRetriesWithoutLosingConversationsAndStopsPollingAfterSuccess() async throws
  {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [ForegroundSyncProtocol.self]
    let defaults = try XCTUnwrap(UserDefaults(suiteName: UUID().uuidString))
    let model = AppModel(
      defaults: defaults, configuredURL: "https://\(UUID().uuidString).example",
      configuration: configuration)
    let client = try XCTUnwrap(model.client)
    try client.saveSession("test")
    defer { model.signOut() }
    let key = client.url("api/contexts").absoluteString
    ForegroundSyncProtocol.statusCodes.withLock { $0[key] = [1: 503] }
    await model.load()
    XCTAssertFalse(model.conversations.isEmpty)
    XCTAssertNotNil(model.error)
    await model.load(refreshIdentity: false)
    XCTAssertNil(model.error)
    XCTAssertEqual(ForegroundSyncProtocol.counts.withLock { $0[key] }, 2)
    await model.load(refreshIdentity: false)
    XCTAssertEqual(ForegroundSyncProtocol.counts.withLock { $0[key] }, 2)
    await model.load()
    XCTAssertEqual(ForegroundSyncProtocol.counts.withLock { $0[key] }, 3)
  }
}

extension NativeConversationSidebarTests {
  func testSlackGroupMembersFlowFromContextResponseToSidebar() throws {
    let contexts = try JSONDecoder().decode(
      WorkspaceContexts.self,
      from: Data(
        #"""
        {"contexts":[
          {"scopeId":"group:team","kind":"group","name":"Alex, Sam","sessionCount":1,"groupMembers":[{"principalId":"alex","displayName":"Alex","avatarUrl":"https://example.test/alex.png"},{"principalId":"sam","displayName":"Sam"}]},
          {"scopeId":"channel:launch","kind":"channel","name":"Launch","sessionCount":1}
        ]}
        """#.utf8)
    ).contexts
    let conversations = contexts.map {
      Conversation(id: $0.scopeId, scopeId: $0.scopeId, threadRef: "slack", surface: "slack")
    }
    let sections = NativeConversationSection.grouped(
      conversations, contexts: Dictionary(uniqueKeysWithValues: contexts.map { ($0.scopeId, $0) }))
    XCTAssertEqual(sections[0].members.map(\.principalId), ["alex", "sam"])
    XCTAssertEqual(sections[0].members[0].avatarUrl, "https://example.test/alex.png")
    XCTAssertNil(sections[0].members[1].avatarUrl)
    XCTAssertTrue(sections[1].members.isEmpty)
    let members = sections[0].members
    XCTAssertEqual(NativeGroupAvatars(members: members).shown.count, 2)
    let large = NativeGroupAvatars(
      members: members + [
        .init(principalId: "taylor", displayName: "Taylor", avatarUrl: nil),
        .init(principalId: "morgan", displayName: "Morgan", avatarUrl: nil),
      ])
    XCTAssertEqual(large.shown.map(\.principalId), ["alex", "sam"])
    XCTAssertEqual(large.remaining, 2)
  }
}

extension NativeConversationSidebarTests {
  func testFolderPreviewKeepsSelectedConversationAndSearchResultsVisible() {
    let conversations = (1...8).map {
      Conversation(id: "chat-\($0)", scopeId: "group:team", threadRef: "web:\($0)")
    }
    let team = WorkspaceContext(
      scopeId: "group:team", kind: "group", name: "Team", isPrivate: nil, sessionCount: 8)
    let section = NativeConversationSection(
      id: "scope:group:team", title: "Team", icon: "person.2", conversations: conversations,
      context: team)
    XCTAssertTrue(section.hasPreview)
    XCTAssertEqual(
      section.preview(showAll: false, selectedID: nil).map(\.id),
      Array(conversations.prefix(5)).map(\.id))
    XCTAssertEqual(
      section.preview(showAll: false, selectedID: "chat-8").map(\.id),
      ["chat-1", "chat-2", "chat-3", "chat-4", "chat-5", "chat-8"])
    XCTAssertEqual(section.preview(showAll: true, selectedID: nil), conversations)
    let pinned = NativeConversationSection(
      id: "pinned", title: "Pinned", icon: "pin", conversations: conversations)
    XCTAssertFalse(pinned.hasPreview)
  }
}
