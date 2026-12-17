import XCTest

@testable import QM

@MainActor
final class ChatActionTests: XCTestCase {
  private typealias Reply = NativeRouteProtocol.Reply
  private let server = NativeRouteProtocol.Server()

  private func chat(_ replies: [String: [Reply]], goal: Conversation.Goal? = nil) throws
    -> ChatModel
  {
    let client = server.client(replies)
    try client.saveSession("test")
    let conversation = Conversation(
      id: "chat", scopeId: "personal:test", threadRef: "web:test:chat", surface: "web",
      canContinue: true, goal: goal)
    return ChatModel(conversation: conversation, client: client, user: "test", knownSession: true)
  }

  private func approvals(_ json: String) throws -> [Approval] {
    try JSONDecoder().decode([Approval].self, from: Data(json.utf8))
  }

  private func bodies(_ path: String) -> [String] {
    server.calls.filter { $0.url.path(percentEncoded: true) == path }.map {
      String(decoding: $0.body, as: UTF8.self)
    }
  }

  func testCredentialApprovalsRouteToKeychainWhileCommandApprovalsStayOnApprovals() async throws {
    let approved = [Reply(body: #"{"ask":{"status":"approved"}}"#)]
    let chat = try chat([
      "POST /api/keychain/approvals/ask:1:2": approved,
      "POST /api/keychain/approvals/ask/standing": approved,
      "POST /api/keychain/approvals/ask-denied": approved,
      "POST /api/approvals/approval": [.init(body: #"{"status":"ok","reply":"Done"}"#)],
    ])
    defer { chat.client.signOut() }
    chat.approvals = try approvals(
      #"""
      [
        {"requestId":"approval","command":"publish","grantModes":{"session":false,"always":false}},
        {"requestId":"keychain:ask:1:2","command":"github (work)","summary":"Use your github credential in Chat","reason":"Credential approval","grantModes":{"session":false,"always":true},"blocksInput":false},
        {"requestId":"keychain:ask/standing","command":"gitlab","grantModes":{"session":false,"always":true},"blocksInput":false},
        {"requestId":"keychain:ask-denied","command":"jira","grantModes":{"session":false,"always":true},"blocksInput":false}
      ]
      """#)
    XCTAssertEqual(chat.approvals.map(\.isCredential), [false, true, true, true])
    XCTAssertEqual(chat.workStatus, .awaitingInput)

    await chat.decide(chat.approvals[1], approved: true)
    await chat.decide(chat.approvals[1], approved: true, scope: "always")
    await chat.decide(chat.approvals[1], approved: false)
    XCTAssertEqual(chat.approvals.map(\.id), ["approval"])
    XCTAssertNil(chat.error)
    XCTAssertEqual(bodies("/api/keychain/approvals/ask:1:2"), [#"{"decision":"once"}"#])
    XCTAssertEqual(bodies("/api/keychain/approvals/ask%2Fstanding"), [#"{"decision":"standing"}"#])
    XCTAssertEqual(bodies("/api/keychain/approvals/ask-denied"), [#"{"decision":"deny"}"#])
    XCTAssertTrue(server.calls(to: "POST /api/approvals/keychain:ask:1:2").isEmpty)

    await chat.decide(chat.approvals[0], approved: true)
    XCTAssertEqual(server.calls(to: "POST /api/approvals/approval").count, 1)
    XCTAssertTrue(chat.approvals.isEmpty)
  }

  func testSubagentApprovalDoesNotFollowTheChildRunInTheParentChat() async throws {
    let chat = try chat([
      "POST /api/approvals/child": [.init(body: #"{"status":"queued","runId":"child-run"}"#)]
    ])
    defer { chat.client.signOut() }
    chat.approvals = try approvals(
      #"[{"requestId":"child","command":"install package","subagent":"Rig builder","blocksInput":false}]"#
    )
    XCTAssertEqual(chat.approvals[0].subagent, "Rig builder")
    XCTAssertNotEqual(chat.workStatus, .awaitingInput)

    let approved = await chat.decide(chat.approvals, approved: true)
    XCTAssertTrue(approved)
    XCTAssertTrue(chat.approvals.isEmpty)
    XCTAssertNil(chat.activeRunID)
    XCTAssertEqual(
      server.calls.map { $0.url.path(percentEncoded: true) }, ["/api/approvals/child"])
  }

  func testApprovingACardSendsSubagentsFirstTogetherWhatRunsOnApprovalAndKeepsTheDraft()
    async throws
  {
    let done = [Reply(body: #"{"status":"ok","reply":"Done"}"#)]
    let chat = try chat(["POST /api/approvals/child": done, "POST /api/approvals/first": done])
    defer { chat.client.signOut() }
    chat.approvals = try approvals(
      #"""
      [
        {"requestId":"first","sessionId":"chat","command":"deploy","executesOnApprove":true,"grantModes":{"session":true,"always":false}},
        {"requestId":"second","sessionId":"chat","command":"notify","executesOnApprove":true,"grantModes":{"session":true,"always":false}},
        {"requestId":"child","sessionId":"agent","command":"install","subagent":"Rig builder","blocksInput":false,"grantModes":{"session":true,"always":false}}
      ]
      """#)
    chat.draft = "Half-written"

    let approved = await chat.decide(chat.approvals, approved: true, scope: "session")
    XCTAssertTrue(approved)
    XCTAssertEqual(
      server.calls.filter { $0.method == "POST" }.map { $0.url.path },
      ["/api/approvals/child", "/api/approvals/first"])
    let own = try XCTUnwrap(server.calls(to: "POST /api/approvals/first").first?.json)
    XCTAssertEqual(own["also"] as? [String], ["second"])
    XCTAssertEqual(own["scope"] as? String, "session")
    XCTAssertTrue(chat.approvals.isEmpty)
    XCTAssertEqual(chat.draft, "Half-written")
  }

  func testACardHomedFromAnotherConversationIsDecidedWithoutBeingTakenForThisChatsRun()
    async throws
  {
    let cards =
      #"[{"requestId":"fired","sessionId":"cron","command":"deploy"},{"requestId":"routed","sessionId":"thread","command":"publish"}]"#
    let chat = try chat([
      "POST /api/approvals/fired": [.init(status: 202, body: #"{"status":"queued"}"#)],
      "POST /api/approvals/routed": [
        .init(status: 202, body: #"{"status":"queued","runId":"other-run"}"#)
      ],
      "GET /api/sessions/chat/approvals": [.init(body: "{\"approvals\":\(cards)}")],
    ])
    defer { chat.client.signOut() }
    chat.approvals = try approvals(cards)

    let approved = await chat.decide(chat.approvals, approved: true)
    XCTAssertTrue(approved)
    XCTAssertNil(chat.error)
    XCTAssertTrue(chat.approvals.isEmpty)
    XCTAssertEqual(
      server.calls.map(\.route).filter { $0.hasPrefix("POST") },
      ["POST /api/approvals/fired", "POST /api/approvals/routed"])
  }

  func testARefusedDecisionOnACardRaisedElsewhereStaysWithItsReason() async throws {
    let fired = #"{"requestId":"fired","sessionId":"cron","command":"deploy"}"#
    let chat = try chat([
      "POST /api/approvals/fired": [
        .init(status: 403, body: #"{"status":"refused","reason":"Not visible to you here"}"#),
        .init(body: #"{"status":"pending_approval","reason":"Decide the pending call first"}"#),
      ],
      "GET /api/sessions/chat/approvals": [.init(body: "{\"approvals\":[\(fired)]}")],
    ])
    defer { chat.client.signOut() }
    chat.approvals = try approvals("[\(fired)]")

    for reason in ["Not visible to you here", "Decide the pending call first"] {
      let approved = await chat.decide(chat.approvals, approved: true)
      XCTAssertFalse(approved)
      XCTAssertEqual(chat.error, reason)
      XCTAssertEqual(chat.approvals.map(\.id), ["fired"])
    }
  }

  func testARequestTheServerLeftPendingAfterABatchComesBackToTheCard() async throws {
    let second =
      #"{"requestId":"second","sessionId":"chat","command":"notify","executesOnApprove":true}"#
    let chat = try chat([
      "POST /api/approvals/first": [.init(body: #"{"status":"queued","runId":"run"}"#)],
      "GET /api/runs/active": [.init(body: "{}")],
      "GET /api/sessions/chat": [.init(body: #"{"items":[]}"#)],
      "GET /api/sessions/chat/approvals": [.init(body: #"{"approvals":[\#(second)]}"#)],
    ])
    defer { chat.client.signOut() }
    chat.approvals = try approvals(
      #"[{"requestId":"first","sessionId":"chat","command":"deploy","executesOnApprove":true},\#(second)]"#
    )

    let sent = await chat.decide(chat.approvals, approved: true)
    XCTAssertTrue(sent)
    XCTAssertEqual(
      server.calls(to: "POST /api/approvals/first").first?.json["also"] as? [String], ["second"])
    XCTAssertEqual(chat.approvals.map(\.id), ["second"])
  }

  func testFailedDecisionStopsTheCardKeepsItsApprovalsAndReportsIt() async throws {
    let chat = try chat([
      "POST /api/approvals/child": [
        .init(status: 500, body: #"{"message":"Could not reach it"}"#)
      ],
      "POST /api/approvals/own": [.init(body: #"{"status":"ok","reply":"Done"}"#)],
      "GET /api/sessions/chat/approvals": [
        .init(
          body:
            #"{"approvals":[{"requestId":"own","command":"deploy"},{"requestId":"child","command":"install","subagent":"Rig builder","blocksInput":false},{"requestId":"later","sessionId":"cron","command":"notify"}]}"#
        )
      ],
    ])
    defer { chat.client.signOut() }
    chat.approvals = try approvals(
      #"[{"requestId":"own","command":"deploy"},{"requestId":"child","command":"install","subagent":"Rig builder","blocksInput":false}]"#
    )

    let approved = await chat.decide(chat.approvals, approved: true)
    XCTAssertFalse(approved)
    XCTAssertEqual(chat.approvals.map(\.id), ["own", "child", "later"])
    XCTAssertNotNil(chat.error)
    XCTAssertTrue(server.calls(to: "POST /api/approvals/own").isEmpty)
    XCTAssertFalse(chat.deciding)
  }

  func testReplyingDeclinesOnlyTheApprovalsThisChatRaised() async throws {
    let chat = try chat([
      "POST /api/turn": [.init(body: #"{"status":"ok","reply":"Switched to staging"}"#)]
    ])
    defer {
      DraftStore.removeAccount(chat.attachmentAccount)
      chat.client.signOut()
    }
    chat.approvals = try approvals(
      #"[{"requestId":"own","sessionId":"chat","command":"deploy"},{"requestId":"child","command":"install","subagent":"Rig builder","blocksInput":false},{"requestId":"homed","sessionId":"cron","command":"publish"}]"#
    )
    XCTAssertEqual(chat.approvals.filter { chat.raisedHere($0) }.map(\.id), ["own"])
    chat.draft = "Use staging instead"

    let sent = await chat.send(decliningApprovals: true)
    XCTAssertTrue(sent)
    let turn = try XCTUnwrap(server.calls(to: "POST /api/turn").first?.json)
    XCTAssertEqual(turn["declinePendingApprovals"] as? Bool, true)
    XCTAssertEqual(turn["text"] as? String, "Use staging instead")
    XCTAssertEqual(chat.approvals.map(\.id), ["child", "homed"])
    XCTAssertTrue(chat.draft.isEmpty)
  }

  func testAnAcceptedSendIsSettlingUntilItsRunIsLookedUp() async throws {
    let active = "GET /api/runs/active"
    let chat = try chat([
      "POST /api/turn": [.init(body: #"{"status":"queued","runId":"run"}"#)],
      active: [.init(body: "{}")],
    ])
    defer {
      DraftStore.removeAccount(chat.attachmentAccount)
      chat.client.signOut()
    }
    chat.approvals = try approvals(
      #"[{"requestId":"child","command":"install","subagent":"Rig builder","blocksInput":false}]"#
    )
    chat.draft = "Check the ferries"
    server.hold(active)
    let send = Task { await chat.send() }
    try await eventually { self.server.isHeld(active) }
    XCTAssertFalse(chat.sending)
    XCTAssertTrue(chat.draft.isEmpty)
    XCTAssertNil(chat.activeRunID)
    XCTAssertFalse(composer(chat).composerApproves)

    server.release(active)
    let sent = await send.value
    XCTAssertTrue(sent)
    XCTAssertTrue(composer(chat).composerApproves)
  }

  private func composer(_ chat: ChatModel) -> ChatComposer {
    ChatComposer(
      model: chat,
      dictation: NativeDictationModel(provider: WorkspaceSpeechToTextProvider(client: chat.client)),
      viewport: 0, composerFocused: .constant(false), showingAgents: .constant(false),
      showingRuntime: .constant(false), openedConversation: .constant(nil),
      showingWorkers: .constant(false), work: nil,
      retryingHistory: false, retryHistory: {}, toLatest: {}, liftTranscript: {})
  }

  func testATurnStoppedOnARequestKeepsTheCardsOtherConversationsRaised() async throws {
    let chat = try chat([
      "POST /api/turn": [
        .init(
          body:
            #"{"status":"pending_approval","pendingApprovals":[{"requestId":"own","sessionId":"chat","command":"deploy"}]}"#
        )
      ]
    ])
    defer {
      DraftStore.removeAccount(chat.attachmentAccount)
      chat.client.signOut()
    }
    chat.approvals = try approvals(
      #"[{"requestId":"earlier","sessionId":"chat","command":"build"},{"requestId":"homed","sessionId":"cron","command":"publish"},{"requestId":"child","command":"install","subagent":"Rig builder","blocksInput":false}]"#
    )
    chat.draft = "Go on"

    let sent = await chat.send()
    XCTAssertFalse(sent)
    XCTAssertEqual(chat.approvals.map(\.id), ["own", "homed", "child"])
  }

  func testASubagentAskingIsReadIntoTheChatsApprovalsWithoutBlockingTheComposer() async throws {
    let chat = try chat([
      "GET /api/sessions/chat/approvals": [
        .init(
          body:
            #"{"approvals":[{"requestId":"child","sessionId":"agent","command":"install","subagent":"Rig builder","blocksInput":false}]}"#
        )
      ]
    ])
    defer { chat.client.signOut() }
    await chat.loadApprovals()
    XCTAssertEqual(chat.approvals.map(\.subagent), ["Rig builder"])
    XCTAssertNotEqual(chat.workStatus, .awaitingInput)
  }

  func testAReadMadeBeforeADecisionDoesNotBringTheApprovalBack() async throws {
    let list = "GET /api/sessions/chat/approvals"
    let chat = try chat([
      list: [
        .init(body: #"{"approvals":[{"requestId":"own","command":"deploy"}]}"#),
        .init(body: #"{"approvals":[]}"#),
      ],
      "POST /api/approvals/own": [.init(body: #"{"status":"ok","reply":"Done"}"#)],
    ])
    defer { chat.client.signOut() }
    chat.approvals = try approvals(#"[{"requestId":"own","command":"deploy"}]"#)
    server.hold(list)
    let read = Task { await chat.loadApprovals() }
    try await eventually { self.server.isHeld(list) }

    let approved = await chat.decide(chat.approvals, approved: true)
    XCTAssertTrue(approved)
    server.release(list)
    await read.value
    XCTAssertTrue(chat.approvals.isEmpty)
    XCTAssertEqual(server.calls(to: list).count, 2)
  }

  func testPendingCredentialDecisionKeepsTheApproval() async throws {
    let chat = try chat([
      "POST /api/keychain/approvals/ask": [.init(body: #"{"ask":{"status":"pending"}}"#)]
    ])
    defer { chat.client.signOut() }
    chat.approvals = try approvals(
      #"[{"requestId":"keychain:ask","command":"github","grantModes":{"session":false,"always":true},"blocksInput":false}]"#
    )
    await chat.decide(chat.approvals[0], approved: true)
    XCTAssertEqual(chat.approvals.map(\.id), ["keychain:ask"])
    XCTAssertNotNil(chat.error)
    XCTAssertFalse(chat.sending)
  }

  func testGoalCancelClearsTheGoalHidesMissingGoalsAndReportsBusy() async throws {
    let goal = Conversation.Goal(objective: "Ship the release")
    let cancel = "POST /api/sessions/chat/goal/cancel"
    let cancelled = try chat(
      [
        cancel: [
          .init(body: #"{"cancelled":true}"#),
          .init(status: 409, body: #"{"error":"busy","message":"Still finishing a reply."}"#),
          .init(status: 409, body: #"{"error":"no_open_goal"}"#),
        ]
      ], goal: goal)
    defer { cancelled.client.signOut() }
    await cancelled.cancelGoal()
    XCTAssertNil(cancelled.goal)
    XCTAssertNil(cancelled.error)
    XCTAssertEqual(server.calls(to: cancel).count, 1)

    let busy = try chat([:], goal: goal)
    await busy.cancelGoal()
    XCTAssertEqual(busy.goal, goal)
    XCTAssertEqual(busy.error, "Still finishing a reply.")

    let gone = try chat([:], goal: goal)
    await gone.cancelGoal()
    XCTAssertNil(gone.goal)
    XCTAssertNil(gone.error)

    await gone.cancelGoal()
    XCTAssertEqual(server.calls(to: cancel).count, 3)
  }

  func testResumingAGoalSendsTheResumePromptAndKeepsTheDraft() async throws {
    let chat = try chat(
      [
        "POST /api/sessions/chat/goal/resume": [.init(body: #"{"resumed":true}"#)],
        "POST /api/turn": [.init(body: #"{"status":"ok","reply":"On it"}"#)],
      ], goal: .init(objective: "Ship the release", status: "paused"))
    defer {
      DraftStore.removeAccount(chat.attachmentAccount)
      chat.client.signOut()
    }
    chat.draft = "Half-written"
    await chat.resumeGoal()
    XCTAssertEqual(
      server.calls(to: "POST /api/turn").first?.json["text"] as? String, "Continue the goal.")
    XCTAssertEqual(chat.goal?.paused, false)
    XCTAssertEqual(chat.draft, "Half-written")
    XCTAssertFalse(chat.hasActionError)
  }

  func testTheNextPromptIsSuggestedOncePerReply() async throws {
    let suggest = "POST /api/sessions/chat/next-prompt"
    let chat = try chat([
      "GET /api/sessions/chat": [
        .init(
          body:
            #"{"items":[{"seq":0,"createdAt":1,"kind":"UserMessage","text":"Hi","body":{}},{"seq":1,"createdAt":2,"kind":"AgentMessage","text":"Hello","body":{}}]}"#
        )
      ],
      suggest: [.init(body: #"{"suggestion":"Draft the launch post"}"#)],
    ])
    defer { chat.client.signOut() }
    let composer = ComposerModel()
    XCTAssertNil(ComposerModel.nextPromptKey(chat))
    await chat.refresh()
    await composer.suggestNextPrompt(chat)
    await composer.suggestNextPrompt(chat)
    XCTAssertEqual(composer.suggestedPrompt(chat), "Draft the launch post")
    XCTAssertEqual(server.calls(to: suggest).count, 1)
    chat.attachments = [
      UploadAttachment(name: "a.txt", mimetype: "text/plain", sizeBytes: 1, blobId: "a")
    ]
    XCTAssertNil(composer.suggestedPrompt(chat))
  }

  func testGoalWorkedTimeCountsTheRunningTurn() throws {
    let goal = try JSONDecoder().decode(
      Conversation.Goal.self,
      from: Data(
        #"{"objective":"Ship","activeMs":61000,"runningSince":0}"#.utf8))
    XCTAssertEqual(goal.workedLabel(runningAt: nil), "1m 1s worked")
    XCTAssertEqual(goal.workedLabel(runningAt: Date(timeIntervalSince1970: 3600)), "1h 1m worked")
    XCTAssertEqual(
      Conversation.Goal(objective: "Ship", floor: "1m").workedLabel(runningAt: nil),
      "0s worked · 1m floor")
  }

  func testStopAcceptsARunThatAlreadyEndedAndReportsWhenStoppingDidNothing() async throws {
    let signal = "POST /api/runs/run/signal"
    let ended = try chat([
      signal: [
        .init(status: 409, body: #"{"accepted":false,"reason":"terminal"}"#),
        .init(status: 409, body: #"{"accepted":false,"reason":"signals_unavailable"}"#),
      ]
    ])
    defer { ended.client.signOut() }
    ended.activeRunID = "run"
    ended.error = "Earlier failure"
    await ended.stop()
    XCTAssertNil(ended.error)

    let ignored = try chat([:])
    ignored.activeRunID = "run"
    await ignored.stop()
    XCTAssertEqual(ignored.error, "QM could not stop this response (signals_unavailable).")
    XCTAssertEqual(server.calls(to: signal).count, 2)
  }

  func testDetachRefreshesTheRowAndIsOnlyAvailableToSubagents() async throws {
    let detach = "POST /api/sessions/chat/detach"
    let row =
      #"{"session":{"id":"chat","scopeId":"personal:test","threadRef":"web:test:chat","surface":"web","canContinue":true}}"#
    let subagent = try chat([
      detach: [.init(body: #"{"detached":true}"#)], "GET /api/sessions/row": [.init(body: row)],
    ])
    defer { subagent.client.signOut() }
    subagent.conversation.parentSessionId = "parent"
    XCTAssertTrue(subagent.conversation.isSubagent)
    await subagent.detach()
    XCTAssertFalse(subagent.conversation.isSubagent)
    XCTAssertTrue(subagent.conversation.canReply)
    XCTAssertNil(subagent.error)
    XCTAssertEqual(server.calls(to: detach).count, 1)
    XCTAssertEqual(server.calls(to: "GET /api/sessions/row").count, 1)

    try await chat([:]).detach()
    XCTAssertEqual(server.calls(to: detach).count, 1)
  }

  func testDismissingASuggestedActivityHidesItAtOnceThenRefillsFromTheServer() async throws {
    let identity = Identity(
      user: "test", personalScope: "personal:test", companyName: nil, displayName: nil,
      suggestedActivities: ["a", "b", "c", "d"].map {
        SuggestedActivity(id: $0, title: "Activity \($0)", prompt: "Do \($0)", icon: nil)
      }, suggestedActivitiesGeneration: true)
    let refill = "POST /api/suggested-activities"
    let client = server.client([
      "POST /api/suggested-activities/dismiss": [.init(body: #"{"dismissed":true}"#)],
      refill: [
        .init(
          body:
            #"{"activities":[{"id":"e","title":"E","prompt":"Do e","icon":"yc","source":"from Gmail"}]}"#
        )
      ],
    ])
    let model = NativeSuggestedActivitiesModel(client: client, refillDelay: .zero)
    model.dismiss(identity.suggestedActivities![0], for: identity)
    XCTAssertEqual(model.activities(for: identity).map(\.id), ["b", "c", "d"])
    try await eventually { model.activities(for: identity).map(\.id) == ["e"] }
    XCTAssertEqual(bodies("/api/suggested-activities/dismiss"), [#"{"id":"a"}"#])
    let body = try XCTUnwrap(server.calls(to: refill).first?.json)
    XCTAssertEqual(body["refresh"] as? Bool, true)
    XCTAssertEqual(body["poll"] as? Bool, true)
    XCTAssertEqual(model.activities(for: identity).first?.source, "from Gmail")
  }

  func testSuggestedActivitiesAreDismissibleOnlyWhenGenerated() throws {
    var identity = Identity(
      user: "test", personalScope: "personal:test", companyName: nil, displayName: nil,
      suggestedActivities: ["a", "b", "c", "d"].map {
        SuggestedActivity(id: $0, title: "Activity \($0)", prompt: "Do \($0)", icon: nil)
      })
    let model = NativeSuggestedActivitiesModel(client: server.client())
    func suggestions() -> NativeSuggestedActivities {
      NativeSuggestedActivities(model: model, identity: identity) { _ in }
    }
    XCTAssertFalse(suggestions().dismissible)
    identity.suggestedActivitiesGeneration = true
    XCTAssertTrue(suggestions().dismissible)
  }
}
