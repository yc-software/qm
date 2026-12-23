import AVFAudio
import SwiftUI
import XCTest
import os

@testable import QM

final class NativeVoiceTests: XCTestCase {
  @MainActor
  func testSettingsListTheWorkspacesModelsAndSaveTheOnePicked() async throws {
    let server = NativeRouteProtocol.Server()
    server.reply(
      "GET /api/audio-models",
      #"{"live":{"model":null,"models":[]},"dictation":{"model":"gpt-transcribe","models":[{"id":"gpt-transcribe","name":"GPT-Transcribe","description":"Default","provider":"OpenAI"},{"id":"scribe_v3","name":"Scribe v3","description":"Most accurate","provider":"ElevenLabs"}]}}"#
    )
    server.reply("PUT /api/audio-models", #"{"dictation":"scribe_v3"}"#)
    enableAccessibilityElements()
    let controller = UIHostingController(
      rootView: NavigationStack { NativeAudioModelSettings(client: server.client()) })
    try await hosting(controller) { window in
      @MainActor func row(_ label: String) async throws -> NSObject {
        @MainActor func matches() -> [NSObject] {
          accessibleElements(in: window).filter { $0.accessibilityLabel?.hasPrefix(label) == true }
        }
        try await eventually(
          "No row starting with \(label): \(accessibleElements(in: window).compactMap { $0.accessibilityLabel })"
        ) { !matches().isEmpty }
        return try XCTUnwrap(matches().first)
      }
      _ = try await row("Talk to QM isn't set up in this workspace")
      let current = try await row("GPT-Transcribe, OpenAI · Default")
      XCTAssertTrue(current.accessibilityTraits.contains(.selected))
      let other = try await row("Scribe v3, ElevenLabs · Most accurate")
      XCTAssertTrue(other.accessibilityActivate())
      try await eventually { !server.calls(to: "PUT /api/audio-models").isEmpty }
      let saved = try XCTUnwrap(server.calls(to: "PUT /api/audio-models").first).json
      XCTAssertEqual(saved as? [String: String], ["dictation": "scribe_v3"])
      capture(window, named: "voice-models")
    }
  }

  @MainActor
  func testSettingsDontCallVoiceMissingOnAWorkspaceThatCantListItsModels() async throws {
    let server = NativeRouteProtocol.Server()
    server.reply("GET /api/audio-models", status: 404, #"{"error":"not_found"}"#)
    enableAccessibilityElements()
    let controller = UIHostingController(
      rootView: NavigationStack { NativeAudioModelSettings(client: server.client()) })
    try await hosting(controller) { window in
      @MainActor func labels() -> [String] {
        accessibleElements(in: window).compactMap(\.accessibilityLabel)
      }
      try await eventually { labels().contains { $0.hasPrefix("This workspace doesn't offer") } }
      XCTAssertFalse(labels().contains { $0.contains("isn't set up") })
    }
  }

  @MainActor
  func testDictationAppendsWithoutReplacingOrDuplicatingTheDraft() {
    XCTAssertEqual(
      NativeDictationModel.appending(" new words ", to: "Existing draft"),
      "Existing draft new words")
    XCTAssertEqual(NativeDictationModel.appending("new words", to: "List:\n"), "List:\nnew words")
    XCTAssertEqual(NativeDictationModel.appending(" ", to: "Keep this"), "Keep this")
  }

  @MainActor
  func testDictationAudioTapProcessesBuffersOffMainActor() async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(
      "qm-dictation-tap-\(UUID().uuidString).m4a")
    defer { try? FileManager.default.removeItem(at: url) }
    let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
    nonisolated(unsafe) let buffer = try XCTUnwrap(
      AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4_800))
    buffer.frameLength = 4_800
    let samples = try XCTUnwrap(buffer.floatChannelData?.pointee)
    for index in 0..<Int(buffer.frameLength) { samples[index] = 0.25 }
    let recording = try DictationRecording(url: url, format: format)
    let meter = DictationLevel()
    let errors = OSAllocatedUnfairLock(initialState: [String]())
    nonisolated(unsafe) let tap = dictationAudioTap(recording: recording, meter: meter) {
      message in errors.withLock { $0.append(message) }
    }
    let calledOnMainThread = await withCheckedContinuation { continuation in
      DispatchQueue.global(qos: .userInitiated).async {
        tap(buffer, AVAudioTime(sampleTime: 0, atRate: 48_000))
        continuation.resume(returning: Thread.isMainThread)
      }
    }
    recording.finish()
    XCTAssertFalse(calledOnMainThread)
    XCTAssertTrue(errors.withLock { $0.isEmpty })
    XCTAssertGreaterThan(try AVAudioFile(forReading: url).length, 0)
    XCTAssertEqual(meter.read(last: 2).count, 2)
  }

  @MainActor
  func testCanceledPreparationCannotStartTheMicrophoneOrChangeTheDraft() async {
    let provider = DelayedDictationProvider()
    let model = NativeDictationModel(provider: provider)
    model.start()
    for _ in 0..<100 {
      if provider.continuation != nil { break }
      await Task.yield()
    }
    XCTAssertEqual(model.state, .preparing)
    model.cancel()
    provider.continuation?.resume()
    for _ in 0..<10 { await Task.yield() }
    XCTAssertEqual(model.state, .idle)
    XCTAssertNil(model.completedText)
    XCTAssertNil(model.error)
  }

  @MainActor
  func testCaptionsDeduplicateAndStayBounded() {
    var transcript = NativeVoiceTranscript()
    for index in 0..<250 {
      let event: [String: Any] = [
        "type": "session.input_transcript.delta", "event_id": "\(index)", "delta": "Hello",
        "start_ms": Double(index * 3000), "end_ms": Double(index * 3000 + 200),
      ]
      XCTAssertTrue(transcript.append(event))
      XCTAssertFalse(transcript.append(event))
    }
    XCTAssertEqual(transcript.fragments.count, 200)
    XCTAssertEqual(transcript.fragments.first?.role, "You")
  }
  @MainActor
  func testTranscriptKeepsEachThingSaidInOneBubbleWhileSpeakersOverlap() {
    var transcript = NativeVoiceTranscript()
    let deltas: [(String, String, Double, Double)] = [
      ("input", "Check", 0, 200), ("output", "Sure", 100, 300),
      ("input", " for", 200, 400), ("input", " Slack", 400, 600),
      ("output", ".", 300, 500), ("input", " open loops", 600, 1000),
      ("output", "One moment.", 1300, 1700),
      ("input", "On your computer", 5000, 5500), ("input", " ,", 6400, 6500),
      ("input", " then tell me", 6500, 7000),
    ]
    for (role, text, start, end) in deltas {
      XCTAssertTrue(
        transcript.append([
          "type": "session.\(role)_transcript.delta", "delta": text,
          "start_ms": start, "end_ms": end,
        ]))
    }
    transcript.beginSession()
    XCTAssertTrue(
      transcript.append([
        "type": "session.input_transcript.delta", "delta": "Hello again", "start_ms": 5200.0,
        "end_ms": 5600.0,
      ]))
    XCTAssertEqual(
      transcript.fragments.map(\.text),
      [
        "Check for Slack open loops", "Sure. One moment.", "On your computer, then tell me",
        "Hello again",
      ])
    XCTAssertEqual(transcript.fragments.map(\.role), ["You", "QM", "You", "You"])
  }

  @MainActor
  func testVoiceInterleavesActivityAndSpeechWithoutReplayingPolledTools() throws {
    var transcript = NativeVoiceTranscript()
    func speech(_ text: String, _ start: Double) -> [String: Any] {
      [
        "type": "session.output_transcript.delta", "delta": text,
        "start_ms": start, "end_ms": start + 100,
      ]
    }
    let tools = try JSONDecoder().decode(
      [Item].self,
      from: Data(
        #"""
        [{"createdAt":1,"seq":2,"kind":"ToolCall","callId":"c1","tool":"search","body":{}},{"createdAt":2,"seq":3,"kind":"ToolCall","callId":"c2","tool":"execute","body":{}}]
        """#.utf8))
    func rows() -> [String] {
      transcript.sections.map { section in
        let tools = section.items.compactMap { item -> String? in
          if case .work(let work) = item.content { work.entry.tool } else { nil }
        }
        return (section.isActivity ? tools.joined(separator: "+") : "message")
          + (section.status == .working ? " working" : "")
      }
    }
    _ = transcript.append(speech("Checking.", 0))
    transcript.beginRun("run")
    XCTAssertEqual(rows(), ["message", " working"])
    transcript.appendActivity([tools[0]], runID: "run")
    XCTAssertEqual(rows(), ["message", "search working"])
    _ = transcript.append(speech(" Found it.", 4000))
    transcript.appendActivity(tools, runID: "run")
    XCTAssertEqual(rows(), ["message", "search", "message", "execute working"])
    transcript.finishRun("run", worked: nil)
    transcript.appendResult("One result")
    XCTAssertEqual(rows(), ["message", "search", "message", "execute", "message"])
    guard case .speech(let first) = transcript.items[0].content,
      case .speech(let second) = transcript.items[2].content,
      case .result(let result) = transcript.items[4].content
    else { return XCTFail("Events must retain arrival order") }
    XCTAssertEqual(first.text, "Checking.")
    XCTAssertEqual(second.text, " Found it.")
    XCTAssertEqual(result, "One result")
    transcript.appendStatus("Added to QM's running task")
    guard case .message(let line) = transcript.sections.last?.items.first?.content,
      case .status("Added to QM's running task") = line.notice
    else { return XCTFail("A status line must reach the transcript as a notice") }
  }

  func testVoiceCondensesARunOfToolsIntoOneGroupWithItsWorkDuration() throws {
    var transcript = NativeVoiceTranscript()
    let entries = try JSONDecoder().decode(
      [Item].self,
      from: Data(
        #"""
        [{"createdAt":1,"seq":2,"kind":"ToolCall","callId":"c1","tool":"search","body":{}},{"createdAt":2,"seq":3,"kind":"ToolResult","callId":"c1","tool":"search","body":{}},{"createdAt":3,"seq":4,"kind":"ToolCall","callId":"c2","tool":"execute","body":{}},{"createdAt":4,"seq":5,"kind":"ToolResult","callId":"c2","tool":"execute","body":{}}]
        """#.utf8))
    transcript.beginRun("run")
    for count in [1, 2, 2, 3, 4] {
      transcript.appendActivity(Array(entries.prefix(count)), runID: "run")
    }
    XCTAssertEqual(transcript.sections.count, 1)
    let results = transcript.sections[0].items.map { item -> String? in
      if case .work(let work) = item.content { work.result?.kind } else { nil }
    }
    XCTAssertEqual(results, ["ToolResult", "ToolResult"])
    XCTAssertTrue(NativeActivitySummary(section: transcript.sections[0]).animating)
    var disconnected = transcript
    disconnected.endRuns()
    XCTAssertFalse(NativeActivitySummary(section: disconnected.sections[0]).animating)
    let finished = try JSONDecoder().decode(
      StreamEvent.self,
      from: Data(
        #"{"type":"CUSTOM","name":"run","value":{"status":"done","startedAt":1000,"finishedAt":13000}}"#
          .utf8))
    transcript.finishRun("run", worked: finished.run?.workDuration)
    let summary = NativeActivitySummary(section: transcript.sections[0])
    XCTAssertEqual(summary.title, "Searched, ran commands")
    XCTAssertEqual(summary.duration, "Worked for 12s")
  }

  @MainActor
  func testRestartingVoiceContinuesTheSameConversationAndTranscript() async {
    VoiceTaskProtocol.turnThreads.withLock { $0 = [] }
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [VoiceTaskProtocol.self]
    let client = APIClient(
      baseURL: URL(string: "https://voice-resume.example")!, configuration: configuration)
    let model = NativeVoiceModel(
      client: client, conversation: nil, microphonePermission: { false })
    model.available = true
    model.transcript.appendStatus("Earlier")
    for text in ["One", "Two"] {
      await model.start()
      model.connected = true
      await model.submit(text, delegation: text, revision: model.revision)
      model.finish()
    }
    let threads = VoiceTaskProtocol.turnThreads.withLock { $0 }
    XCTAssertEqual(threads.count, 2)
    XCTAssertEqual(threads.first, threads.last)
    XCTAssertTrue(
      model.transcript.items.contains {
        if case .status("Earlier") = $0.content { return true }
        return false
      })
    XCTAssertTrue(model.canStartOver)
    model.startOver()
    XCTAssertTrue(model.transcript.items.isEmpty)
  }

  @MainActor
  func testVoiceMicrophoneDenialStopsConnectingAndOffersSettings() async {
    let model = NativeVoiceModel(
      client: APIClient(baseURL: URL(string: "https://voice-permission.example")!),
      conversation: nil, microphonePermission: { false })
    model.available = true
    await model.start()
    XCTAssertFalse(model.connecting)
    XCTAssertFalse(model.connected)
    XCTAssertFalse(model.stopping)
    XCTAssertEqual(model.permissionError, .microphoneDenied)
    XCTAssertEqual(model.status, NativeAudioPermissionError.microphoneDenied.localizedDescription)
  }

  @MainActor
  func testEndingVoiceDuringPermissionPromptIgnoresALateGrant() async throws {
    let requested = expectation(description: "Microphone permission requested")
    var permission: CheckedContinuation<Bool, Never>?
    let model = NativeVoiceModel(
      client: APIClient(baseURL: URL(string: "https://voice-permission.example")!),
      conversation: nil
    ) {
      await withCheckedContinuation {
        permission = $0
        requested.fulfill()
      }
    }
    model.available = true
    let starting = Task { await model.start() }
    defer {
      permission?.resume(returning: false)
      starting.cancel()
      model.finish()
    }
    await fulfillment(of: [requested], timeout: 2)
    let prompt = try XCTUnwrap(permission)
    permission = nil
    XCTAssertTrue(model.connecting)
    model.finish()
    let stoppedRevision = model.revision
    let stoppedStatus = model.status
    prompt.resume(returning: true)
    await starting.value
    XCTAssertFalse(model.connecting)
    XCTAssertFalse(model.connected)
    XCTAssertFalse(model.stopping)
    XCTAssertNil(model.permissionError)
    XCTAssertEqual(model.revision, stoppedRevision)
    XCTAssertEqual(model.status, stoppedStatus)
  }

  @MainActor
  func testEndingVoiceCancelsQueuedTaskBeforeSubmission() async {
    NativeResourcesProtocol.state.withLock { $0 = .init() }
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [NativeResourcesProtocol.self]
    let client = APIClient(
      baseURL: URL(string: "https://voice-lifecycle.example")!, configuration: configuration)
    let model = NativeVoiceModel(client: client, conversation: nil)
    model.connected = true
    let revision = model.revision
    let queued = Task {
      await model.submit("Do work", delegation: "late", revision: revision)
    }
    model.finish()
    await queued.value
    XCTAssertTrue(NativeResourcesProtocol.state.withLock { $0.requests.isEmpty })
    XCTAssertFalse(model.connected)
  }

  @MainActor
  func testVoiceDisplaysCompletedReplyWhileRunStillHasBackgroundWork() async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [VoiceTaskProtocol.self]
    let client = APIClient(
      baseURL: URL(string: "https://voice-task.example")!, configuration: configuration)
    let model = NativeVoiceModel(client: client, conversation: nil)
    model.connected = true
    let task = Task {
      await model.submit("Read my tasks", delegation: "call", revision: model.revision)
    }
    defer {
      task.cancel()
      model.finish()
    }
    try await eventually { model.taskStatus == "Verified result" }
    XCTAssertEqual(model.taskStatus, "Verified result")
    let sections = model.transcript.sections
    guard sections.map(\.isActivity) == [true, false] else {
      return XCTFail("The run's tools must come before its result")
    }
    XCTAssertEqual(sections[0].items.count, 2)
    XCTAssertEqual(NativeActivitySummary(section: sections[0]).duration, "Worked for 12s")
  }

  @MainActor
  func testEndingVoiceMidRunLeavesNothingWorking() async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [VoiceTaskProtocol.self]
    let client = APIClient(
      baseURL: URL(string: "https://voice-running.example")!, configuration: configuration)
    let model = NativeVoiceModel(client: client, conversation: nil)
    model.connected = true
    let task = Task {
      await model.submit("Read my tasks", delegation: "call", revision: model.revision)
    }
    defer { task.cancel() }
    func working() -> Bool {
      model.transcript.sections.last.map { $0.status == .working && !$0.items.isEmpty } ?? false
    }
    try await eventually { working() }
    model.finish()
    XCTAssertEqual(model.transcript.sections.map(\.status), [nil])
  }

  @MainActor
  func testVoiceWaitsForApprovalMetadataAfterReplyTextCompletes() async {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [VoiceTaskProtocol.self]
    let client = APIClient(
      baseURL: URL(string: "https://metadata-\(UUID()).example")!, configuration: configuration)
    let model = NativeVoiceModel(client: client, conversation: nil)
    model.connected = true
    await model.submit("Read my tasks", delegation: "call", revision: model.revision)
    XCTAssertEqual(model.taskStatus?.hasPrefix("QM needs your approval"), true)
    model.finish()
  }

  @MainActor
  func testVoiceMakesSubmissionFailureVisible() async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [VoiceTaskProtocol.self]
    let client = APIClient(
      baseURL: URL(string: "https://voice-failure.example")!, configuration: configuration)
    let model = NativeVoiceModel(client: client, conversation: nil)
    model.connected = true
    await model.submit("Read my tasks", delegation: "call", revision: model.revision)
    XCTAssertTrue(model.taskStatus?.contains("Could not confirm") == true)
    XCTAssertTrue(model.taskStatus?.contains("Unavailable") == true)
    model.finish()
  }

  @MainActor
  func testRetriedHandOffReusesItsIdempotencyKey() async throws {
    VoiceTaskProtocol.turnKeys.withLock { $0 = [] }
    VoiceTaskProtocol.turnRuntimes.withLock { $0 = [] }
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [VoiceTaskProtocol.self]
    let client = APIClient(
      baseURL: URL(string: "https://voice-failure-retry.example")!, configuration: configuration)
    let model = NativeVoiceModel(client: client, conversation: nil)
    model.connected = true
    await model.submit("Read my tasks", delegation: "call", revision: model.revision)
    await model.submit("Read my tasks", delegation: "call", revision: model.revision)
    await model.submit("Read my mail", delegation: "other", revision: model.revision)
    let keys = VoiceTaskProtocol.turnKeys.withLock { $0 }
    XCTAssertEqual(keys.count, 3)
    XCTAssertEqual(
      VoiceTaskProtocol.turnRuntimes.withLock { $0 }, Array(repeating: "fast", count: 3))
    XCTAssertEqual(keys[0], keys[1])
    XCTAssertNotEqual(keys[0], keys[2])
    for key in keys {
      XCTAssertNotNil(key.wholeMatch(of: /[A-Za-z0-9._-]{1,128}/))
    }
    XCTAssertNotEqual(
      NativeVoiceModel.submissionKey(revision: UUID(), delegation: "call"), keys[0])
    XCTAssertNotEqual(
      NativeVoiceModel.submissionKey(revision: model.revision, delegation: nil),
      NativeVoiceModel.submissionKey(revision: model.revision, delegation: nil))
    model.finish()
  }

  @MainActor
  func testAudioInterruptionsAndHeadphoneRemovalDoNotEndVoice() {
    let model = NativeVoiceModel(
      client: APIClient(baseURL: URL(string: "https://voice.example")!), conversation: nil)
    model.connected = true
    let revision = model.revision
    model.interruptAudio(AVAudioSession.InterruptionType.began.rawValue)
    XCTAssertTrue(model.connected)
    XCTAssertTrue(model.status.contains("interrupted"))
    model.interruptAudio(AVAudioSession.InterruptionType.ended.rawValue)
    XCTAssertTrue(model.connected)
    XCTAssertTrue(model.muted)
    model.headphonesDisconnected()
    XCTAssertTrue(model.connected)
    XCTAssertTrue(model.muted)
    XCTAssertEqual(model.revision, revision)
    model.finish()
  }

  @MainActor
  func testSpokenUpdatesWaitThroughInterruptionUntilExplicitUnmute() {
    let model = NativeVoiceModel(
      client: APIClient(baseURL: URL(string: "https://voice.example")!), conversation: nil)
    model.connected = true
    defer { model.finish() }
    let bridge = NativeVoiceBridge()
    model.interruptAudio(AVAudioSession.InterruptionType.began.rawValue)
    bridge.say("Verified result", delegation: "d1")
    XCTAssertFalse(model.canSpeak)
    XCTAssertTrue(bridge.takeOutgoing(canSend: model.canSpeak).isEmpty)
    model.interruptAudio(AVAudioSession.InterruptionType.ended.rawValue)
    XCTAssertTrue(bridge.takeOutgoing(canSend: model.canSpeak).isEmpty)
    model.toggleMute()
    XCTAssertTrue(model.canSpeak)
    XCTAssertEqual(bridge.takeOutgoing(canSend: model.canSpeak).count, 1)
    XCTAssertTrue(bridge.takeOutgoing(canSend: model.canSpeak).isEmpty)
  }
}

@MainActor
private final class DelayedDictationProvider: SpeechToTextProvider {
  var continuation: CheckedContinuation<Void, any Error>?
  func availability() async throws {
    try await withCheckedThrowingContinuation { continuation = $0 }
  }
  func transcribe(file: URL) async throws -> String { "Unused" }
}

final class VoiceTaskProtocol: URLProtocol, @unchecked Sendable {
  static let counts = OSAllocatedUnfairLock(initialState: [String: Int]())
  static let turnKeys = OSAllocatedUnfairLock(initialState: [String]())
  static let turnRuntimes = OSAllocatedUnfairLock(initialState: [String]())
  static let turnThreads = OSAllocatedUnfairLock(initialState: [String]())
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func startLoading() {
    let failed = request.url?.host?.hasPrefix("voice-failure") == true
    if request.url?.path == "/api/turn",
      let object = try? JSONSerialization.jsonObject(with: request.bodyData) as? [String: Any],
      let key = object["idempotencyKey"] as? String
    {
      Self.turnKeys.withLock { $0.append(key) }
      let fast = object["fastMode"] as? Bool == true ? "fast" : ""
      let runtime = object["model"] as? String ?? fast
      Self.turnRuntimes.withLock { $0.append(runtime) }
      if let thread = object["threadRef"] as? String {
        Self.turnThreads.withLock { $0.append(thread) }
      }
    }
    var body =
      failed
      ? #"{"message":"Unavailable"}"#
      : request.url?.path == "/api/turn"
        ? #"{"runId":"run","status":"queued"}"#
        : #"{"status":"running","replyComplete":true,"startedAt":1000,"finishedAt":13000,"activity":[{"seq":1,"createdAt":1,"kind":"ToolCall","callId":"search-1","tool":"search","body":{}},{"seq":2,"createdAt":2,"kind":"ToolCall","callId":"read-1","tool":"read","body":{}}],"result":{"status":"ok","reply":"Verified result"}}"#
    if request.url?.host?.hasPrefix("voice-running") == true, request.url?.path != "/api/turn" {
      body =
        #"{"status":"running","activity":[{"seq":1,"createdAt":1,"kind":"ToolCall","callId":"search-1","tool":"search","body":{}}],"result":null}"#
    }
    if request.url?.host?.hasPrefix("metadata-") == true, request.url?.path != "/api/turn" {
      let count = Self.counts.withLock { values in
        values[request.url!.absoluteString, default: 0] += 1
        return values[request.url!.absoluteString]!
      }
      body =
        count == 1
        ? #"{"status":"running","replyComplete":true,"partial":"Review the action","result":null}"#
        : #"{"status":"done","result":{"status":"pending_approval"}}"#
    }
    client?.urlProtocol(
      self,
      didReceive: HTTPURLResponse(
        url: request.url!, statusCode: failed ? 503 : 200,
        httpVersion: nil, headerFields: ["content-type": "application/json"])!,
      cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(body.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }
  override func stopLoading() {}
}
