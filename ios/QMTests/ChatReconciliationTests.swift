import SwiftUI
import XCTest

@testable import QM

@MainActor
private final class Sighting {
  var seen = false
}

@MainActor
final class ChatReconciliationTests: ChatStubTestCase {
  func testBurstPublishesAllTextAndTerminalCannotBeOverwrittenByDelayedPartial() async throws {
    let probe = PublishProbe()
    let chat = try chat("stream-burst", probe: probe)
    defer {
      chat.pause()
      chat.client.signOut()
    }
    let clock = chat.client.baseURL.host!
    await chat.resume()
    await until { chat.partial.count == 200 }
    XCTAssertEqual(chat.partial, String(repeating: "x", count: 200))
    ChatReconciliationProtocol.holdTicks(clock)
    await stub { $0.parkedTicks[clock] == 1 }
    release(chat, "/api/runs/run/events", 1)
    await until { chat.activeRunID == nil }
    ChatReconciliationProtocol.advanceTick(clock)
    await Task.yield()
    XCTAssertFalse(probe.wroteAfterTick)
    let approvals = key(chat, "/api/sessions/chat/approvals")
    await stub { $0.received[approvals] == 2 }
    XCTAssertTrue(chat.partial.isEmpty)
    XCTAssertNil(chat.activeRunID)
    XCTAssertEqual(chat.messages.last?.text, "Answer")
  }

  func testRefusedRunKeepsItsReasonInTheTranscriptAcrossRefreshes() async throws {
    let chat = try chat("outcome-refused")
    defer { chat.client.signOut() }
    await chat.resume()
    await until { chat.activeRunID == nil && chat.messages.last?.role == "error" }
    await chat.refresh()
    await chat.refresh()
    XCTAssertEqual(chat.messages.map(\.text), ["Question", "Ask an admin for access."])
    XCTAssertNil(chat.error)
  }

  func testStoppedRunShowsAStopMarkerAndNoPlaceholderReply() async throws {
    let chat = try chat("outcome-stopped")
    defer { chat.client.signOut() }
    await chat.resume()
    await until { chat.activeRunID == nil && chat.messages.last?.notice != nil }
    await chat.refresh()
    XCTAssertEqual(chat.messages.map(\.text), ["Question", ""])
    guard case .stopped = chat.messages.last?.notice else {
      return XCTFail("Expected the stop marker to be the last row")
    }
  }

  func testPausingStreamPreventsDelayedTextPublication() async throws {
    let chat = try chat("stream-burst")
    defer { chat.client.signOut() }
    await chat.resume()
    let events = key(chat, "/api/runs/run/events")
    await stub { $0.loaded[events] == 1 }
    chat.pause()
    let partial = chat.partial
    await stub { $0.stopped[events] == 1 }
    release(chat, "/api/runs/run/events", 1)
    XCTAssertEqual(chat.partial, partial)
    XCTAssertEqual(ChatReconciliationProtocol.log.loaded[events], 1)
  }

  func testCachedHistoryTracksEntryChangesAndPreservesItDuringStreaming() throws {
    let chat = try chat("cached-history")
    defer { chat.client.signOut() }
    let entry = try JSONDecoder().decode(
      Item.self,
      from: Data(
        #"{"seq":1,"createdAt":1,"kind":"UserMessage","text":"Question","body":{"speakerId":"alice"}}"#
          .utf8))
    chat.items = [entry]
    XCTAssertEqual(chat.messages.map(\.text), ["Question"])
    chat.partial = "Streaming"
    XCTAssertEqual(chat.messages.map(\.text), ["Question"])
    chat.items.removeAll()
    XCTAssertTrue(chat.messages.isEmpty)
    XCTAssertTrue(chat.transcriptEntries.isEmpty)
  }

  func testStalledReconnectDoesNotOverwriteRecoveredPartial() async throws {
    let chat = try chat("reconnect-stall")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    let events = key(chat, "/api/runs/run/events")
    await stub { $0.received[events] == 2 }
    XCTAssertEqual(chat.partial, "Newer recovered text")
  }

  func testExistingSessionWaitsForSuccessfulHistoryBeforeShowingEmptyState() async throws {
    let chat = try chat("empty-history")
    defer { chat.client.signOut() }
    XCTAssertFalse(chat.hasLoadedTranscript)
    let view = ChatView(model: chat)
    XCTAssertTrue(view.showsInitialHistoryPlaceholder)
    let loaded = await chat.refresh()
    XCTAssertTrue(loaded)
    XCTAssertTrue(chat.hasLoadedTranscript)
    XCTAssertTrue(chat.messages.isEmpty)
    XCTAssertFalse(view.showsInitialHistoryPlaceholder)
  }

  func testFailedHistoryDoesNotBecomeAConfirmedEmptyConversation() async throws {
    let chat = try chat("missing-history")
    defer { chat.client.signOut() }
    let loaded = await chat.refresh()
    XCTAssertFalse(loaded)
    XCTAssertFalse(chat.hasLoadedTranscript)
    XCTAssertTrue(chat.reconnecting)
    XCTAssertNil(chat.error)
    XCTAssertTrue(ChatView(model: chat).showsInitialHistoryPlaceholder)
  }

  func testNewConversationCanShowWelcomeImmediately() throws {
    let existing = try chat("new-history")
    defer { existing.client.signOut() }
    let fresh = ChatModel(
      conversation: existing.conversation, client: existing.client, user: "test",
      knownSession: false)
    XCTAssertTrue(fresh.hasLoadedTranscript)
    XCTAssertTrue(fresh.messages.isEmpty)
    XCTAssertFalse(ChatView(model: fresh).showsInitialHistoryPlaceholder)
  }

  func testInitialHistoryPlaceholderDoesNotCoverExistingOrPendingContent() throws {
    let chat = try chat("initial-history-content")
    defer { chat.client.signOut() }
    let view = ChatView(model: chat)
    XCTAssertTrue(view.showsInitialHistoryPlaceholder)

    chat.sending = true
    XCTAssertFalse(view.showsInitialHistoryPlaceholder)
    chat.sending = false
    chat.activeRunID = "run"
    XCTAssertFalse(view.showsInitialHistoryPlaceholder)
    chat.activeRunID = nil
    chat.partial = "Incoming response"
    XCTAssertFalse(view.showsInitialHistoryPlaceholder)
    chat.partial = ""
    chat.pending = PendingSend(text: "Saved message", idempotencyKey: "saved")
    XCTAssertFalse(view.showsInitialHistoryPlaceholder)
    chat.pending = nil
    chat.items = try JSONDecoder().decode(
      [Item].self,
      from: Data(
        #"[{"seq":1,"createdAt":1000,"kind":"UserMessage","text":"Existing message","body":{"speakerId":"alice"}}]"#
          .utf8))
    XCTAssertFalse(view.showsInitialHistoryPlaceholder)
    XCTAssertEqual(chat.messages.first?.text, "Existing message")
  }

  func testRecordedPostSuppressesActiveStreamingCopy() async throws {
    let chat = try chat("posted-active")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { !chat.partial.isEmpty }
    XCTAssertEqual(chat.partial, "Answer")
    XCTAssertEqual(chat.displayedPartial, "")
    XCTAssertEqual(chat.messages.map(\.text), ["Question", "Answer"])
  }

  func testReplyCompleteKeepsFollowingReasoningAndFinalResult() async throws {
    let chat = try chat("reply-complete")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.liveReasoning.first?.text == "Checking another issue" }
    XCTAssertEqual(chat.activeRunID, "run")
    XCTAssertEqual(chat.displayedPartial, "Continuing")
    release(chat, "/api/runs/run/events", 1)
    await until { chat.activeRunID == nil }
    XCTAssertEqual(chat.messages.last?.text, "Answer")
  }

  func testResumeSnapshotWithoutPartialKeepsAlreadyVisibleText() async throws {
    let chat = try chat("resume-empty")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.partial == "Already visible" }
    chat.pause()
    await chat.resume()
    await until { chat.liveReasoning.first?.text == "Continuing after resume" }
    XCTAssertEqual(chat.activeRunID, "run")
    XCTAssertEqual(chat.displayedPartial, "Already visible")
  }

  func testRecordedPostSuppressesCompletedFallbackWhenFinalRefreshFails() async throws {
    let chat = try chat("posted-finish")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.activeRunID == nil && chat.reconnecting }
    XCTAssertNil(chat.activeRunID)
    XCTAssertNil(chat.error)
    XCTAssertEqual(chat.displayedPartial, "")
    XCTAssertEqual(chat.messages.map(\.text), ["Question", "Answer", ""])
    XCTAssertEqual(chat.messages[1].activity.compactMap(\.seq), [2, 3])
    XCTAssertEqual(chat.messages.last?.activity.compactMap(\.seq), [4, 5])
  }

  func testRecordedPostRetainsLaterActivityAcrossSuccessfulStaleRefreshes() async throws {
    let chat = try chat("posted-lag")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.activeRunID == nil && chat.messages.last?.activity.count == 2 }
    XCTAssertNil(chat.activeRunID)
    XCTAssertNil(chat.error)
    let refreshed = await chat.refresh()
    XCTAssertTrue(refreshed)
    XCTAssertEqual(chat.messages.map(\.text), ["Question", "Answer", ""])
    XCTAssertEqual(chat.messages[1].activity.compactMap(\.seq), [2, 3])
    XCTAssertEqual(chat.messages.last?.activity.compactMap(\.seq), [4, 5])
    XCTAssertEqual(chat.runPresentations.count, 1)
  }

  func testInheritedHistoryLoadsAtTheForkBoundaryWithoutFetchingCurrentPages() async throws {
    let chat = try chat("fork-history")
    defer { chat.client.signOut() }
    chat.conversation.forkedFrom = .init(sessionId: "source", title: "Original")
    chat.conversation.forkBoundarySeq = 5
    chat.earlierItems = 9999
    chat.items = try JSONDecoder().decode(
      [Item].self,
      from: Data(
        #"[{"seq":10000,"createdAt":10000,"kind":"UserMessage","text":"Latest question","body":{"speakerId":"alice"}}]"#
          .utf8))
    await chat.loadInheritedHistory()
    XCTAssertNil(chat.error)
    XCTAssertEqual(
      chat.messages.map(\.text), ["Inherited question", "Inherited answer", "Latest question"])
    XCTAssertEqual(chat.items.map(\.seq), [10000])
    XCTAssertEqual(chat.earlierItems, 9999)
    XCTAssertFalse(chat.needsEarlierHistory(for: 5))
    XCTAssertTrue(chat.needsEarlierHistory(for: 5000))
    XCTAssertFalse(chat.needsEarlierHistory(for: 10000))
    await chat.loadInheritedHistory()
    XCTAssertEqual(
      ChatReconciliationProtocol.log.received[key(chat, "/api/sessions/chat")], 1)
  }

  func testInheritedHistoryCanRetryAfterFailure() async throws {
    let chat = try chat("fork-history-retry")
    defer { chat.client.signOut() }
    chat.conversation.forkedFrom = .init(sessionId: "source", title: "Original")
    chat.conversation.forkBoundarySeq = 5
    await chat.loadInheritedHistory()
    XCTAssertNotNil(chat.error)
    XCTAssertFalse(chat.hasActionError)
    XCTAssertFalse(chat.loadingInherited)
    await chat.loadInheritedHistory()
    XCTAssertNil(chat.error)
    XCTAssertEqual(chat.messages.map(\.text), ["Inherited question", "Inherited answer"])
  }

  func testDelayedHistoryLoadingPreservesAFailedFollowUp() async throws {
    for inherited in [true, false] {
      let chat = try chat("fork-history-held")
      defer { chat.client.signOut() }
      chat.conversation.forkedFrom = .init(sessionId: "source", title: "Original")
      chat.conversation.forkBoundarySeq = 5
      chat.items = try JSONDecoder().decode(
        [Item].self,
        from: Data(
          #"[{"seq":6,"createdAt":6,"kind":"UserMessage","text":"Latest question","body":{"speakerId":"alice"}}]"#
            .utf8))
      let loading = Task {
        if inherited { await chat.loadInheritedHistory() } else { await chat.loadEarlier() }
      }
      let history = key(chat, "/api/sessions/chat")
      await stub { $0.received[history] == 1 }
      chat.draft = "Keep this follow-up"
      await chat.send()
      XCTAssertEqual(chat.error, "Could not send follow-up.")
      XCTAssertTrue(chat.hasActionError)
      release(chat, "/api/sessions/chat", 1)
      await loading.value
      XCTAssertEqual(
        chat.messages.map(\.text), ["Inherited question", "Inherited answer", "Latest question"])
      XCTAssertEqual(chat.error, "Could not send follow-up.")
      XCTAssertTrue(chat.hasActionError)
      XCTAssertEqual(chat.pending?.text, "Keep this follow-up")
      XCTAssertEqual(chat.draft, "Keep this follow-up")
    }
  }

  func testCompletedReplyRetainsActivityWhileTranscriptHistoryLags() async throws {
    let chat = try chat("activity-lag")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.messages.last?.role == "assistant" }
    XCTAssertEqual(chat.messages.map(\.text), ["Question", "Answer"])
    XCTAssertEqual(chat.messages.last?.activity.first?.text, "Working through it.")
    XCTAssertNil(chat.activeRunID)
    XCTAssertEqual(chat.displayedPartial, "")
  }

  func testCompletedReplyIsVisibleWithoutActiveStatusWhileHistoryRefreshWaits() async throws {
    let chat = try chat("finish-held")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    let history = key(chat, "/api/sessions/chat")
    await stub { $0.received[history, default: 0] >= 2 }
    XCTAssertNil(chat.activeRunID)
    XCTAssertFalse(chat.showsWorkingStatus)
    XCTAssertEqual(chat.messages.map(\.text), ["Question", "Answer"])
    XCTAssertEqual(chat.displayedPartial, "")
    release(chat, "/api/sessions/chat", 2)
    await until { chat.activeRunID == nil }
    XCTAssertEqual(chat.messages.map(\.text), ["Question", "Answer"])
    XCTAssertEqual(chat.displayedPartial, "")
  }

  func testFinalReplyRemainsVisibleAfterCommentaryWhileHistoryRefreshWaits() async throws {
    let chat = try chat("phase-finish-held")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    let history = key(chat, "/api/sessions/chat")
    await stub { $0.received[history, default: 0] >= 2 }
    XCTAssertNil(chat.activeRunID)
    XCTAssertFalse(chat.showsWorkingStatus)
    XCTAssertEqual(chat.displayedPartial, "")
    XCTAssertEqual(chat.messages.map(\.text), ["Question", "First update", "Answer"])
    release(chat, "/api/sessions/chat", 2)
    await until { chat.activeRunID == nil }
    XCTAssertEqual(chat.messages.map(\.text), ["Question", "First update", "Answer"])
  }

  func testFinalTranscriptNeverAppearsBesideStreamingCopyWhileApprovalsArePending() async throws {
    let chat = try chat("delayed")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    let answer = Sighting()
    let invariant = watch {
      guard chatMessages(chat.items).contains(where: { $0.role == "assistant" }) else { return }
      answer.seen = true
      XCTAssertEqual(chat.displayedPartial, "")
      XCTAssertNil(chat.activeRunID)
    }
    defer { invariant.stop() }
    await chat.resume()
    let approvals = key(chat, "/api/sessions/chat/approvals")
    await stub { $0.received[approvals] == 2 }
    XCTAssertTrue(chatMessages(chat.items).contains { $0.role == "assistant" })
    XCTAssertEqual(chat.displayedPartial, "")
    XCTAssertNil(chat.activeRunID)
    release(chat, "/api/sessions/chat/approvals", 2)
    await stub { $0.loaded[approvals] == 2 }
    XCTAssertTrue(answer.seen)
    XCTAssertEqual(chatMessages(chat.items).filter { $0.role == "assistant" }.count, 1)
    XCTAssertNil(ChatReconciliationProtocol.log.received[key(chat, "/api/runs/run")])
  }

  func testApprovalsFailureCannotResurrectStreamingCopy() async throws {
    let chat = try chat("failure")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.reconnecting }
    XCTAssertEqual(chatMessages(chat.items).last?.text, "Answer")
    XCTAssertEqual(chat.displayedPartial, "")
    XCTAssertNil(chat.activeRunID)
  }

  func testMessageSentDuringActiveRunWaitsInTheQueue() async throws {
    let chat = try chat("active-failure")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.partial == "Still writing" }
    chat.draft = "Next"
    await chat.send()
    XCTAssertEqual(
      chat.queue.inputs, [QueuedInput(runId: "next", text: "Next", hasAttachments: nil)])
    XCTAssertFalse(chat.messages.contains { $0.text == "Next" })
  }

  func testSteeredSendWaitsAsASteerInsteadOfQueueing() async throws {
    let chat = try chat("active-failure")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.partial == "Still writing" }
    chat.draft = "Next"
    await chat.send(steer: true)
    XCTAssertEqual(chat.queue.steering.map(\.text), ["Next"])
    XCTAssertFalse(chat.messages.contains { $0.text == "Next" })
  }

  func testSteeredQueuedMessageStaysVisibleUntilTheRunRecordsIt() async throws {
    let chat = try chat("steered-live")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await chat.queue.refresh()
    XCTAssertEqual(chat.queue.inputs.map(\.text), ["Change course"])
    chat.queue.steer(chat.queue.inputs[0])
    await until { chat.queue.steering.map(\.text) == ["Change course"] && !chat.queue.mutating }
    XCTAssertNil(chat.liveTimeline?.messages.first { $0.steered })
    release(chat, "/api/runs/run/events", 1)
    await until { chat.liveTimeline?.messages.first { $0.steered }?.text == "Change course" }
    XCTAssertTrue(chat.queue.steering.isEmpty)
  }

  func testCompetingIdleRefreshCannotResurrectStreamingCopy() async throws {
    let chat = try chat("idle")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    let approvals = key(chat, "/api/sessions/chat/approvals")
    await stub { $0.received[approvals] == 2 }
    await chat.reconcileActivity(.init(runId: nil, queued: []))
    XCTAssertEqual(chat.displayedPartial, "")
    XCTAssertEqual(chatMessages(chat.items).filter { $0.role == "assistant" }.count, 1)
  }

  func testCompletedReplayWithoutRunIDReconcilesBeforeFailedApprovals() async throws {
    let chat = try chat("replay-failure")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    chat.draft = "Question"
    let sending = Task { await chat.send() }
    let approvals = key(chat, "/api/sessions/chat/approvals")
    await stub { $0.received[approvals] == 2 }
    XCTAssertEqual(chat.items.count, 2)
    XCTAssertEqual(chat.displayedPartial, "")
    release(chat, "/api/sessions/chat/approvals", 2)
    await sending.value
    XCTAssertTrue(chat.reconnecting)
    XCTAssertNil(chat.error)
    XCTAssertNil(chat.activeRunID)
    XCTAssertEqual(chat.displayedPartial, "")
  }

  func testStaleActivityCannotRestartCompletedRun() async throws {
    let chat = try chat("stale")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.items.count == 2 }
    await chat.reconcileActivity(.init(runId: "run", queued: []))
    XCTAssertNil(chat.activeRunID)
    XCTAssertEqual(ChatReconciliationProtocol.log.received[key(chat, "/api/runs/run/events")], 1)
    XCTAssertEqual(chat.displayedPartial, "")
  }

  func testPreviousRunCompletingDuringQueuedSubmissionKeepsItsOwnIdentity() async throws {
    let chat = try chat("overlap-completing")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    let recorded = Sighting()
    let invariant = watch {
      let answers = chat.messages.filter { $0.role == "assistant" && $0.text == "Answer" }
      guard !answers.isEmpty else { return }
      recorded.seen = true
      XCTAssertEqual(answers.count, 1)
      XCTAssertEqual(chat.displayedPartial, "")
    }
    defer { invariant.stop() }
    await chat.resume()
    chat.draft = "Next"
    let submitting = Task { await chat.send() }
    let active = key(chat, "/api/runs/active")
    let approvals = key(chat, "/api/sessions/chat/approvals")
    await stub { $0.received[active] == 2 }
    release(chat, "/api/runs/run/events", 1)
    await stub { $0.received[approvals] == 2 }
    release(chat, "/api/runs/active", 2)
    await submitting.value
    XCTAssertTrue(recorded.seen)
    XCTAssertNil(chat.activeRunID)
    XCTAssertFalse(chat.messages.contains { $0.text == "Next" })
  }

  func testAcceptedInputStaysVisibleUntilHistoryRecordsItsRun() async throws {
    let chat = try chat("accepted")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    chat.draft = "Question"
    await chat.send()
    XCTAssertTrue(chat.items.isEmpty)
    XCTAssertEqual(chat.messages.map(\.text), ["Question"])
    await chat.refresh()
    XCTAssertEqual(chat.messages.map(\.text), ["Question"])
    XCTAssertEqual(chat.messages.first?.sequence, 1)
  }

  func testIdenticalRepliesAcrossSeparateRunsRemainVisible() throws {
    let items = try JSONDecoder().decode(
      [Item].self,
      from: Data(
        #"""
        [{"seq":1,"createdAt":1,"kind":"UserMessage","turnId":"old","text":"Repeat","body":{"speakerId":"alice"}},{"seq":2,"createdAt":2,"kind":"AgentMessage","text":"Same answer","body":{}},{"seq":3,"createdAt":3,"kind":"UserMessage","turnId":"new","text":"Repeat","body":{"speakerId":"alice"}}]
        """#.utf8))
    XCTAssertTrue(hasRecordedRunReply(items, runID: "old"))
    XCTAssertFalse(hasRecordedRunReply(items, runID: "new"))
    XCTAssertEqual(chatMessages(items).count, 3)
  }

  func testSteeringWithoutRunIDKeepsTheActiveRunAssociation() throws {
    let items = try JSONDecoder().decode(
      [Item].self,
      from: Data(
        #"""
        [{"seq":1,"createdAt":1,"kind":"UserMessage","turnId":"run","text":"Start","body":{"speakerId":"alice"}},{"seq":2,"createdAt":2,"kind":"SteeringMessage","text":"Steer","body":{}},{"seq":3,"createdAt":3,"kind":"AgentMessage","text":"Done","body":{}}]
        """#.utf8))
    XCTAssertTrue(hasRecordedRunReply(items, runID: "run"))
  }
  func testWithdrawnQueueInputDoesNotReappearWhenActiveRunFinishes() async throws {
    let chat = try chat("overlap")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    chat.draft = "Next"
    await chat.send()
    await chat.reconcileActivity(.init(runId: nil, queued: []))
    let approvals = key(chat, "/api/sessions/chat/approvals")
    let refreshes = ChatReconciliationProtocol.log.received[approvals, default: 0]
    release(chat, "/api/runs/run/events", 1)
    await stub { $0.received[approvals, default: 0] > refreshes }
    XCTAssertNil(chat.activeRunID)
    XCTAssertFalse(chat.messages.contains { $0.text == "Next" })
    XCTAssertFalse(chat.runPresentations.contains { $0.id == "next" })
  }

  func testUnavailableActivityPreservesKnownActiveStreamAfterQueueSubmission() async throws {
    let chat = try chat("active-failure")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.partial == "Still writing" }
    XCTAssertEqual(chat.partial, "Still writing")
    chat.draft = "Next"
    await chat.send()
    XCTAssertEqual(chat.activeRunID, "run")
    XCTAssertEqual(chat.partialRunID, "run")
    XCTAssertEqual(chat.displayedPartial, "Still writing")
    XCTAssertFalse(chat.messages.contains { $0.text == "Next" })
    XCTAssertNil(ChatReconciliationProtocol.log.received[key(chat, "/api/runs/next/events")])
  }

  func testGoalFollowsEachTranscriptRefreshInsteadOfTheListRow() async throws {
    let chat = try chat("goal-page", goal: .init(objective: "Ship the release"))
    defer { chat.client.signOut() }
    XCTAssertEqual(chat.goal?.paused, false)

    await chat.refresh()
    XCTAssertEqual(chat.goal?.objective, "Ship the release")
    XCTAssertEqual(chat.goal?.paused, false)

    await chat.refresh()
    XCTAssertEqual(chat.goal?.paused, true)

    await chat.refresh()
    XCTAssertNil(chat.goal)

    await chat.refresh()
    XCTAssertEqual(chat.goal?.objective, "Ship the release")
    XCTAssertEqual(chat.goal?.paused, false)
    XCTAssertTrue(chat.conversation.canReply)
  }

}
