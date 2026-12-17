import SwiftUI
import XCTest

@testable import QM

@MainActor
final class ChatRunLifecycleTests: ChatStubTestCase {
  func testAcceptedSendFollowsRunWhenConcurrentActivityRefreshIsCancelled() async throws {
    let chat = try chat("lifecycle-accepted")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    chat.draft = "Question"
    let sending = Task { await chat.send() }
    let turn = key(chat, "/api/turn")
    await stub { $0.received[turn] == 1 }
    XCTAssertEqual(chat.draft, "")
    XCTAssertEqual(chat.messages.map(\.text), ["Question"])
    let queue = QueuedInputsModel(
      client: chat.client, threadRef: chat.conversation.threadRef,
      scopeID: chat.conversation.scopeId
    ) { await chat.reconcileActivity($0) }
    let discovering = Task { await queue.refresh() }
    let history = key(chat, "/api/sessions/chat")
    await stub { $0.received[history] == 2 }
    XCTAssertEqual(chat.activeRunID, "run")
    discovering.cancel()
    queue.stop()
    await discovering.value
    release(chat, "/api/sessions/chat", 2)
    release(chat, "/api/turn", 1)
    await sending.value
    await until { chat.partial == "Current response" }
    await queue.refresh()
    XCTAssertEqual(ChatReconciliationProtocol.log.received[turn], 1)
    XCTAssertEqual(ChatReconciliationProtocol.log.received[key(chat, "/api/runs/run/events")], 1)
    XCTAssertEqual(chat.activeRunID, "run")
    XCTAssertEqual(chat.partialRunID, "run")
    XCTAssertEqual(chat.messages.map(\.text), ["Question"])
    XCTAssertFalse(chat.sending)
    XCTAssertNil(chat.pending)
    XCTAssertTrue(chat.draft.isEmpty)
    XCTAssertNil(chat.error)
  }

  func testInactiveSnapshotRepairsActivityAfterResumeLookupFailure() async throws {
    let chat = try chat("lifecycle-resume-failure")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.partial == "Current response" }
    chat.draft = "Keep this unsent draft"
    chat.pause()
    let events = key(chat, "/api/runs/run/events")
    await stub { $0.stopped[events] == 1 }
    await chat.resume()
    XCTAssertEqual(chat.messages.map(\.text), ["Question", "Answer"])
    let queue = QueuedInputsModel(
      client: chat.client, threadRef: chat.conversation.threadRef,
      scopeID: chat.conversation.scopeId
    ) { await chat.reconcileActivity($0) }
    await queue.refresh()
    XCTAssertEqual(ChatReconciliationProtocol.log.received[key(chat, "/api/runs/active")], 3)
    XCTAssertNil(queue.activeRunID)
    XCTAssertNil(chat.activeRunID)
    XCTAssertTrue(chat.displayedPartial.isEmpty)
    XCTAssertEqual(chat.messages.filter { $0.role == "assistant" }.map(\.text), ["Answer"])
    XCTAssertEqual(chat.draft, "Keep this unsent draft")
    XCTAssertNil(chat.error)
  }

  func testInactiveSnapshotDoesNotStopAnAuthoritativelyRunningResponse() async throws {
    let chat = try chat("lifecycle-still-running")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.partial == "Current response" }
    let queue = QueuedInputsModel(
      client: chat.client, threadRef: chat.conversation.threadRef,
      scopeID: chat.conversation.scopeId
    ) { await chat.reconcileActivity($0) }
    await queue.refresh()
    XCTAssertNil(queue.activeRunID)
    XCTAssertEqual(ChatReconciliationProtocol.log.received[key(chat, "/api/runs/active")], 2)
    XCTAssertEqual(ChatReconciliationProtocol.log.received[key(chat, "/api/runs/run/events")], 1)
    XCTAssertEqual(chat.activeRunID, "run")
    XCTAssertEqual(chat.displayedPartial, "Current response")
    XCTAssertEqual(chat.messages.map(\.text), ["Question"])
    XCTAssertNil(chat.error)
  }

  func testTerminalLookupUsesItsActivitySnapshotWhileHistoryLags() async throws {
    let scenarios: [(String, [String], [NativeWorkItem.State])] = [
      ("full", ["Question", "Final update", "Answer"], [.complete]),
      ("empty", ["Question", "Answer"], []),
      ("omitted", ["Question", "Answer"], [.unconfirmed]),
    ]
    for (suffix, messages, states) in scenarios {
      let chat = try chat("lifecycle-terminal-activity-\(suffix)")
      defer {
        chat.pause()
        chat.client.signOut()
      }
      await chat.resume()
      await until { chat.partial == "Current response" }
      XCTAssertEqual(
        chat.timeline.items.compactMap { item -> NativeWorkItem.State? in
          guard case .work(let work) = item.content else { return nil }
          return work.state(active: item.active)
        }, [.running], suffix)

      await chat.reconcileActivity(.init(runId: nil, queued: []))

      XCTAssertEqual(chat.messages.map(\.text), messages, suffix)
      XCTAssertEqual(
        chat.timeline.items.compactMap { item -> NativeWorkItem.State? in
          guard case .work(let work) = item.content else { return nil }
          return work.state(active: item.active)
        }, states, suffix)
      XCTAssertNil(chat.activeRunID, suffix)
      XCTAssertTrue(chat.displayedPartial.isEmpty, suffix)
      XCTAssertNil(chat.error, suffix)
    }
  }

  func testExpandedReasoningUpdatesForSameBlockWithoutTranscriptRefresh() async throws {
    let chat = try chat("lifecycle-reasoning-deltas")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.liveReasoning.first?.text == "First thought" }
    let section = try XCTUnwrap(
      NativeChatTranscriptSection.grouped(
        chat.timeline.items, activeRunID: chat.activeRunID, status: chat.workStatus
      ).last)
    let disclosure = NativeWorkDisclosureState()
    let group = NativeTimelineActivityGroup(
      section: section, client: chat.client, user: chat.user,
      disclosure: disclosure, reasoningText: chat.reasoningText)
    group.expanded.wrappedValue = true
    disclosure.binding(for: "reasoning:\(try XCTUnwrap(section.items.first).id)").wrappedValue =
      true
    let firstTitle = group.title
    let controller = UIHostingController(rootView: group.frame(width: 280))
    let scene = try XCTUnwrap(
      UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let previousWindow = scene.keyWindow
    let window = UIWindow(windowScene: scene)
    window.rootViewController = controller
    window.makeKeyAndVisible()
    defer {
      window.isHidden = true
      window.rootViewController = nil
      previousWindow?.makeKey()
    }
    controller.view.layoutIfNeeded()
    let proposed = CGSize(width: 280, height: 2_000)
    let initialHeight = controller.sizeThatFits(in: proposed).height

    release(chat, "/api/runs/run/events", 1)
    await until { (chat.liveReasoning.first?.text.count ?? 0) > 600 }
    let deadline = ContinuousClock.now + .seconds(3)
    while controller.sizeThatFits(in: proposed).height <= initialHeight + 200,
      ContinuousClock.now < deadline
    {
      try await Task.sleep(for: .milliseconds(20))
    }

    XCTAssertGreaterThan(controller.sizeThatFits(in: proposed).height, initialHeight + 200)
    XCTAssertEqual(ChatReconciliationProtocol.log.received[key(chat, "/api/sessions/chat")], 1)
    XCTAssertEqual(chat.liveReasoning.count, 1)
    XCTAssertEqual(
      group.title,
      NativeThinkingPresentation(text: try XCTUnwrap(chat.liveReasoning.first).text, live: true)
        .title)
    XCTAssertEqual(firstTitle, "Thinking")
  }

  func testReopeningDuringAnEmptyActiveSnapshotKeepsTheResponseAndReconnects() async throws {
    let chat = try chat("lifecycle-still-running")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.partial == "Current response" }
    chat.draft = "Keep my follow-up"
    chat.pause()
    let events = key(chat, "/api/runs/run/events")
    await stub { $0.stopped[events] == 1 }
    await chat.resume()
    await stub { $0.received[events] == 2 }
    XCTAssertEqual(chat.activeRunID, "run")
    XCTAssertEqual(chat.displayedPartial, "Current response")
    XCTAssertEqual(chat.messages.map(\.text), ["Question"])
    XCTAssertEqual(chat.draft, "Keep my follow-up")
    XCTAssertEqual(ChatReconciliationProtocol.log.received[key(chat, "/api/runs/run")], 1)
    XCTAssertNil(chat.error)
  }

  func testHealthyStreamRetriesMissedHistoryAfterReopening() async throws {
    let chat = try chat("lifecycle-history-gap")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.refresh()
    XCTAssertTrue(chat.hasLoadedTranscript)
    XCTAssertEqual(chat.messages.map(\.text), ["Earlier question", "Earlier answer"])
    chat.pause()
    await chat.resume()
    await until { chat.partial == "Current response" }
    XCTAssertEqual(chat.activeRunID, "run")
    XCTAssertTrue(chat.reconnecting)
    XCTAssertEqual(chat.messages.map(\.text), ["Earlier question", "Earlier answer"])
    await chat.reconcileActivity(.init(runId: "run", queued: []))
    XCTAssertEqual(
      chat.messages.map(\.text),
      [
        "Earlier question", "Earlier answer", "Missed question", "Missed answer",
        "Current question",
      ])
    XCTAssertEqual(chat.displayedPartial, "Current response")
    XCTAssertEqual(chat.activeRunID, "run")
    XCTAssertFalse(chat.reconnecting)
    XCTAssertNil(chat.error)
    let history = key(chat, "/api/sessions/chat")
    XCTAssertEqual(ChatReconciliationProtocol.log.received[history], 3)
    await chat.reconcileActivity(.init(runId: "run", queued: []))
    XCTAssertEqual(ChatReconciliationProtocol.log.received[history], 3)
  }

  func testRejectedLookupCannotInterruptTerminalHistoryRefresh() async throws {
    let chat = try chat("lifecycle-terminal-lookup-race")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.partial == "Current response" }
    let lookup = key(chat, "/api/runs/run")
    let history = key(chat, "/api/sessions/chat")
    let reconciling = Task { await chat.reconcileActivity(.init(runId: nil, queued: [])) }
    defer { reconciling.cancel() }
    await stub { $0.received[lookup] == 1 }
    release(chat, "/api/runs/run/events", 1)
    await stub { $0.received[history] == 2 }
    XCTAssertNil(chat.activeRunID)
    XCTAssertNil(chat.liveTimeline)
    XCTAssertTrue(chat.partial.isEmpty)
    XCTAssertEqual(chat.messages.map(\.text), ["Question", "Answer"])
    let stoppedHistory = ChatReconciliationProtocol.log.stopped[history]
    release(chat, "/api/runs/run", 1)
    await reconciling.value
    XCTAssertNil(chat.activeRunID)
    XCTAssertNil(chat.error)
    XCTAssertEqual(ChatReconciliationProtocol.log.stopped[history], stoppedHistory)
    release(chat, "/api/sessions/chat", 2)
    await until { chat.activeRunID == nil && chat.messages.last?.text == "Answer" }
    XCTAssertEqual(chat.messages.map(\.text), ["Question", "Answer"])
    XCTAssertTrue(chat.displayedPartial.isEmpty)
    XCTAssertNil(chat.error)
    XCTAssertEqual(ChatReconciliationProtocol.log.received[lookup], 1)
    XCTAssertEqual(ChatReconciliationProtocol.log.received[key(chat, "/api/runs/run/events")], 1)
  }

  func testFailedResumeReconnectsKnownRunAndLaterRejectionStopsIt() async throws {
    let chat = try chat("lifecycle-unmonitored-rejection")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.partial == "Current response" }
    chat.pause()
    let events = key(chat, "/api/runs/run/events")
    await stub { $0.stopped[events] == 1 }
    await chat.resume()
    XCTAssertEqual(chat.activeRunID, "run")
    await stub { $0.received[events] == 2 }
    XCTAssertNil(chat.error)
    await chat.reconcileActivity(.init(runId: nil, queued: []))
    XCTAssertNil(chat.activeRunID)
    XCTAssertEqual(chat.error, "This run can no longer be accessed.")
    await chat.reconcileActivity(.init(runId: nil, queued: []))
    XCTAssertNil(chat.activeRunID)
    XCTAssertEqual(chat.error, "This run can no longer be accessed.")
    await chat.reconcileActivity(.init(runId: "run", queued: []))
    XCTAssertNil(chat.activeRunID)
    XCTAssertEqual(chat.error, "This run can no longer be accessed.")
    XCTAssertEqual(chat.messages.map(\.text), ["Question"])
    XCTAssertEqual(ChatReconciliationProtocol.log.received[events], 2)
    XCTAssertEqual(ChatReconciliationProtocol.log.received[key(chat, "/api/runs/run")], 1)
    XCTAssertEqual(ChatReconciliationProtocol.log.received[key(chat, "/api/sessions/chat")], 2)
  }

  func testSupersededResumeFailureCannotReplaceNewerHealthyState() async throws {
    let chat = try chat("lifecycle-stale-resume")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    let first = Task { await chat.resume() }
    let active = key(chat, "/api/runs/active")
    await stub { $0.received[active] == 1 }
    await until { chat.error == nil && chat.hasLoadedTranscript }
    await chat.resume()
    await until { chat.partial == "Current response" }
    XCTAssertNil(chat.error)
    release(chat, "/api/runs/active", 1)
    await first.value
    XCTAssertEqual(ChatReconciliationProtocol.log.received[active], 2)
    XCTAssertEqual(ChatReconciliationProtocol.log.received[key(chat, "/api/runs/run/events")], 1)
    XCTAssertEqual(chat.activeRunID, "run")
    XCTAssertEqual(chat.displayedPartial, "Current response")
    XCTAssertNil(chat.error)
  }

  func testBackgroundResumeRestoresSameRunWithoutPublishingStoppedStream() async throws {
    let chat = try chat("lifecycle-background")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.partial == "Before background" }
    chat.draft = "Unsent during background"
    chat.pause()
    let events = key(chat, "/api/runs/run/events")
    await stub { $0.stopped[events] == 1 }
    await chat.resume()
    await until { chat.partial == "Current response" }
    release(chat, "/api/runs/run/events", 1)
    XCTAssertEqual(ChatReconciliationProtocol.log.received[events], 2)
    XCTAssertEqual(ChatReconciliationProtocol.log.loaded[events], 2)
    XCTAssertEqual(chat.activeRunID, "run")
    XCTAssertEqual(chat.displayedPartial, "Current response")
    XCTAssertEqual(chat.messages.map(\.text), ["Question"])
    XCTAssertEqual(chat.draft, "Unsent during background")
    XCTAssertNil(chat.error)
  }

  func testRunFinishedWhilePausedRestoresOneFinalReplyWithoutReopeningStream() async throws {
    let chat = try chat("lifecycle-completed")
    defer {
      chat.pause()
      chat.client.signOut()
    }
    await chat.resume()
    await until { chat.partial == "Current response" }
    chat.pause()
    let events = key(chat, "/api/runs/run/events")
    await stub { $0.stopped[events] == 1 }
    await chat.resume()
    XCTAssertEqual(ChatReconciliationProtocol.log.received[events], 1)
    XCTAssertEqual(ChatReconciliationProtocol.log.received[key(chat, "/api/runs/active")], 2)
    XCTAssertEqual(chat.messages.map(\.text), ["Question", "Answer"])
    XCTAssertNil(chat.activeRunID)
    XCTAssertTrue(chat.displayedPartial.isEmpty)
    XCTAssertNil(chat.error)
  }
}
