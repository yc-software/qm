import SwiftUI
import XCTest

@testable import QM

@MainActor
final class NativeConversationSidebarTests: XCTestCase {
  func testPinnedRowsAppearOnceAndSectionNamesComeFromContexts() {
    let context = WorkspaceContext(
      scopeId: "group:billing", kind: "group", name: "Billing migration", isPrivate: nil,
      sessionCount: 3)
    let conversations = [
      Conversation(id: "pinned", scopeId: context.scopeId, threadRef: "web:pinned", pinned: true),
      Conversation(id: "first", scopeId: context.scopeId, threadRef: "web:first"),
      Conversation(id: "personal", scopeId: "personal:sample", threadRef: "web:personal"),
      Conversation(id: "second", scopeId: context.scopeId, threadRef: "web:second"),
    ]
    let sections = NativeConversationSection.grouped(
      conversations, contexts: [context.scopeId: context])
    XCTAssertEqual(sections.map(\.title), ["Pinned", "Billing migration", "Personal"])
    XCTAssertEqual(sections.map(\.icon), ["pin", "person.2", "person"])
    XCTAssertEqual(
      sections.map { $0.conversations.map(\.id) }, [["pinned"], ["first", "second"], ["personal"]])
  }

  func testConversationsRemainAccessibleWhenContextMetadataIsUnavailable() {
    let conversations = [
      Conversation(
        id: "channel", scopeId: "channel:launch", threadRef: "web:channel",
        channelName: "launch-team"),
      Conversation(id: "group", scopeId: "group:team", threadRef: "web:group"),
      Conversation(id: "team", scopeId: "team:work", threadRef: "web:team"),
    ]
    let sections = NativeConversationSection.grouped(conversations, contexts: [:])
    XCTAssertEqual(
      sections.map(\.title), ["launch-team", "Group conversation", "Shared conversation"])
    XCTAssertEqual(sections.map(\.icon), ["number", "person.2", "folder"])
    XCTAssertEqual(sections.flatMap(\.conversations).map(\.id), conversations.map(\.id))
    XCTAssertTrue(NativeConversationSection.grouped([], contexts: [:]).isEmpty)
  }

  func testUnsentDraftsJoinThePersonalConversationsTheServerKeysByID() {
    let saved = Conversation(id: "saved", scopeId: "personal:u1", threadRef: "web:saved")
    let identity = Identity(
      user: "alice@example.com", personalScope: "personal:u1", companyName: nil, displayName: nil)
    let drafted = SearchQuestion(term: "plan").chat(
      client: APIClient(baseURL: URL(string: "https://qm.example")!), identity: identity)
    let sections = NativeConversationSection.grouped(
      [drafted.conversation, saved], contexts: [:])
    XCTAssertEqual(sections.map(\.title), ["Personal"])
    XCTAssertEqual(sections.first?.conversations.count, 2)
  }

  func testTheOpenChatsRowStillShowsItsUnreadMentions() async throws {
    enableAccessibilityElements()
    var chat = Conversation(
      id: "a", scopeId: "personal:test", threadRef: "web:test:a", surface: "web", title: "Plan")
    chat.unread = true
    chat.mentions = 2
    let row = UIHostingController(
      rootView: NativeConversationRow(conversation: chat, selected: true))
    try await hosting(row) { window in
      try await eventually {
        accessibleElements(in: window).contains {
          $0.accessibilityLabel == "Plan, 2 unread mentions"
        }
      }
    }
  }

  func testConversationsWaitingOnYouLeadTheListOnce() {
    var waiting = Conversation(id: "w", scopeId: "team:work", threadRef: "web:w")
    waiting.awaitingInput = true
    waiting.pinned = true
    var pinned = Conversation(id: "p", scopeId: "team:work", threadRef: "web:p")
    pinned.pinned = true
    let other = Conversation(id: "o", scopeId: "team:work", threadRef: "web:o")
    let sections = NativeConversationSection.grouped([other, pinned, waiting], contexts: [:])
    XCTAssertEqual(sections.map(\.title), ["Waiting on you", "Pinned", "Shared conversation"])
    XCTAssertEqual(sections.map { $0.conversations.map(\.id) }, [["w"], ["p"], ["o"]])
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
    let section = NativeConversationSection(
      id: "scope:group:team", title: "Team", icon: "person.2", conversations: conversations)
    XCTAssertTrue(section.hasPreview)
    XCTAssertEqual(
      section.preview(showAll: false, selectedID: nil).map(\.id),
      Array(conversations.prefix(5)).map(\.id))
    XCTAssertEqual(
      section.preview(showAll: false, selectedID: "chat-8").map(\.id),
      ["chat-1", "chat-2", "chat-3", "chat-4", "chat-5", "chat-8"])
    XCTAssertEqual(section.preview(showAll: true, selectedID: nil), conversations)
    let pinned = NativeConversationSection(
      id: "pinned", title: "Pinned", icon: "pin", conversations: conversations,
      crossScope: true)
    XCTAssertFalse(pinned.hasPreview)
    let personal = NativeConversationSection(
      id: "personal", title: "Personal", icon: "person",
      conversations: (1...8).map {
        Conversation(id: "\($0)", scopeId: "personal:sample", threadRef: "web:\($0)")
      })
    XCTAssertFalse(personal.hasPreview)
  }
}
