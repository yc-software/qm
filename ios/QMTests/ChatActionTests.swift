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
    XCTAssertFalse(ChatView(model: chat).composerApproves)

    server.release(active)
    let sent = await send.value
    XCTAssertTrue(sent)
    XCTAssertTrue(ChatView(model: chat).composerApproves)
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

  func testAReplayedApprovalStopClearsTheResentDraftWhileARefusedResendKeepsIt() async throws {
    let own = #"{"requestId":"own","sessionId":"chat","command":"deploy"}"#
    let refusal = #""reason":"Approve or decline the pending call to continue.","#
    for (reason, accepted) in [("", true), (refusal, false)] {
      let chat = try chat([
        "POST /api/turn": [
          .init(failure: .networkConnectionLost), .init(failure: .networkConnectionLost),
          .init(body: #"{"status":"pending_approval",\#(reason)"pendingApprovals":[\#(own)]}"#),
        ],
        "GET /api/runs/active": [.init(body: "{}")],
        "GET /api/sessions/chat": [.init(body: #"{"items":[]}"#)],
        "GET /api/sessions/chat/approvals": [.init(body: #"{"approvals":[\#(own)]}"#)],
      ])
      defer {
        DraftStore.removeAccount(chat.attachmentAccount)
        chat.client.signOut()
      }
      chat.draft = "Deploy it"
      let lost = await chat.send()
      XCTAssertFalse(lost)
      XCTAssertEqual(chat.draft, "Deploy it")

      let resent = await chat.send()
      XCTAssertEqual(resent, accepted)
      XCTAssertEqual(chat.draft, accepted ? "" : "Deploy it")
      XCTAssertNil(chat.pending)
      XCTAssertEqual(chat.error == nil, accepted)
      XCTAssertEqual(chat.approvals.map(\.id), ["own"])
      let keys = server.calls(to: "POST /api/turn").suffix(2).map {
        $0.json["idempotencyKey"] as? String
      }
      XCTAssertEqual(Set(keys).count, 1)
    }
  }

  func testASendWhoseConnectionDropsIsSentAgainOnceWithTheSameKey() async throws {
    let own = #"{"requestId":"own","sessionId":"chat","command":"deploy"}"#
    for reply in [
      #"{"status":"queued","runId":"run"}"#,
      #"{"status":"pending_approval","pendingApprovals":[\#(own)]}"#,
    ] {
      let chat = try chat([
        "POST /api/turn": [.init(failure: .networkConnectionLost), .init(body: reply)],
        "GET /api/runs/active": [.init(body: "{}")],
        "GET /api/sessions/chat": [.init(body: #"{"items":[]}"#)],
        "GET /api/sessions/chat/approvals": [.init(body: #"{"approvals":[\#(own)]}"#)],
      ])
      defer {
        DraftStore.removeAccount(chat.attachmentAccount)
        chat.client.signOut()
      }
      chat.draft = "Deploy it"
      let sent = await chat.send()
      XCTAssertTrue(sent)
      XCTAssertEqual(chat.draft, "")
      XCTAssertNil(chat.error)
      let keys = server.calls(to: "POST /api/turn").suffix(2).map {
        $0.json["idempotencyKey"] as? String
      }
      XCTAssertEqual(Set(keys).count, 1)
    }
  }

  func testTheSavedSteerPreferenceJoinsARunningTurnInsteadOfQueueing() async throws {
    for (saved, surface, flipped, midTurn) in [
      ("true", "web", false, "steer"), ("null", "web", false, "queue"),
      ("true", "partner-chat", false, "queue"), ("true", "web", true, "queue"),
      ("null", "web", true, "steer"), ("null", "partner-chat", true, "queue"),
    ] {
      let chat = try chat([
        "GET /api/ui-state?key=always-steer": [.init(body: #"{"value":\#(saved),"updatedAt":1}"#)],
        "PUT /api/ui-state": [.init(body: #"{"ok":true,"updatedAt":2}"#)],
        "POST /api/turn": [
          .init(
            body: midTurn == "steer"
              ? #"{"status":"queued","runId":"run","steered":true,"steerTs":"ts1"}"#
              : #"{"status":"queued","runId":"next"}"#)
        ],
        "GET /api/runs/active": [
          .init(
            body: midTurn == "steer"
              ? #"{"runId":"run"}"#
              : #"{"runId":"run","queued":[{"runId":"next","text":"Use the blue one"}]}"#)
        ],
        "GET /api/sessions/chat": [.init(body: #"{"items":[]}"#)],
      ])
      chat.conversation.surface = surface
      defer {
        DraftStore.removeAccount(chat.attachmentAccount)
        chat.client.signOut()
      }
      await chat.steerPreference.load()
      XCTAssertFalse(chat.willSteer)
      chat.activeRunID = "run"
      chat.draft = "Use the blue one"

      let sent = await chat.send(flippingSteer: flipped)
      XCTAssertTrue(sent)
      XCTAssertEqual(
        server.calls(to: "POST /api/turn").last?.json["midTurn"] as? String, midTurn)
      XCTAssertTrue(chat.draft.isEmpty)
      XCTAssertFalse(chat.messages.contains { $0.text == "Use the blue one" })
      XCTAssertEqual(
        chat.queue.steering.map(\.text), midTurn == "steer" ? ["Use the blue one"] : [])
      XCTAssertEqual(
        chat.queue.inputs.map(\.text), midTurn == "steer" ? [] : ["Use the blue one"])
      chat.queue.settleSteering(recorded: ["ts1"])
      XCTAssertTrue(chat.queue.steering.isEmpty)

      await chat.steerPreference.save(false)
      XCTAssertFalse(chat.willSteer)
      XCTAssertEqual(server.calls(to: "PUT /api/ui-state").last?.json["value"] as? Bool, false)
      XCTAssertNil(chat.steerPreference.error)
    }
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

  func testDismissingASuggestedActivityRemovesItOnceTheServerConfirms() async throws {
    let identity = Identity(
      user: "test", companyName: nil, displayName: nil,
      suggestedActivities: ["a", "b", "c", "d"].map {
        SuggestedActivity(id: $0, title: "Activity \($0)", prompt: "Do \($0)", icon: nil)
      })
    let dismiss = "POST /api/suggested-activities/dismiss"
    let client = server.client([
      dismiss: [.init(body: #"{"dismissed":true}"#), .init(body: #"{"dismissed":false}"#)]
    ])
    for (attempt, kept) in [["b", "c", "d"], ["a", "b", "c"]].enumerated() {
      let model = NativeSuggestedActivitiesModel(client: client)
      XCTAssertEqual(model.activities(for: identity).map(\.id), ["a", "b", "c"])
      await model.dismiss(identity.suggestedActivities![0])
      XCTAssertEqual(bodies("/api/suggested-activities/dismiss").count, attempt + 1)
      XCTAssertEqual(bodies("/api/suggested-activities/dismiss").last, #"{"id":"a"}"#)
      XCTAssertEqual(model.activities(for: identity).map(\.id), kept)
      XCTAssertNil(model.dismissing)
    }
  }

  func testSuggestedActivitiesAreDismissibleOnlyWhenGenerated() throws {
    var identity = Identity(
      user: "test", companyName: nil, displayName: nil,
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
