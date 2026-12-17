import AVFAudio
import XCTest

@testable import QM

final class NativeDictationTests: XCTestCase {
  @MainActor
  func testWorkspaceWithoutDictationNeverAsksForTheMicrophone() async throws {
    let provider = DictationProvider()
    provider.unavailable = QMError.message("Dictation is not enabled for this account.")
    var microphoneRequests = 0
    let model = NativeDictationModel(
      provider: provider,
      microphonePermission: {
        microphoneRequests += 1
        return true
      })
    model.start()
    try await eventually { model.state == .idle }
    XCTAssertEqual(model.error, "Dictation is not enabled for this account.")
    XCTAssertNil(model.permissionError)
    XCTAssertNil(model.completedText)
    XCTAssertEqual(microphoneRequests, 0)
    XCTAssertTrue(provider.files.isEmpty)
  }

  @MainActor
  func testDisabledWorkspaceMarksDictationUnavailableButAFailedCheckDoesNot() async throws {
    let provider = DictationProvider()
    provider.unavailable = URLError(.notConnectedToInternet)
    let model = recordingModel(provider)
    model.prepare()
    try await eventually { provider.availabilityChecks == 1 }
    XCTAssertFalse(model.unavailable)
    provider.unavailable = DictationDisabled()
    try await eventually {
      model.prepare()
      return model.unavailable
    }
  }

  @MainActor
  func testPreparedAvailabilityLetsATapRecordWithoutAskingTheWorkspaceAgain() async throws {
    let provider = DictationProvider()
    let model = recordingModel(provider)
    model.prepare()
    try await eventually { model.availabilityConfirmed }
    model.prepare()
    model.start()
    try await eventually { model.state == .recording }
    model.cancel()
    model.start()
    try await eventually { model.state == .recording }
    XCTAssertEqual(provider.availabilityChecks, 1)
    model.cancel()
  }

  func testWaveformScrollsSteadilyWhileTheMicrophoneDeliversBursts() {
    let scroll = NativeWaveformScroll()
    var count = 0
    var steps: [Double] = []
    var previous = scroll.advance(to: count, at: 0)
    for frame in 1...600 {
      let time = Double(frame) / 120
      if frame % 12 == 0 { count += 2 }
      let playhead = scroll.advance(to: count, at: time)
      if frame > 240 { steps.append((playhead - previous) * 120) }
      previous = playhead
    }
    XCTAssertEqual(steps.min() ?? 0, DictationLevel.barsPerSecond, accuracy: 2)
    XCTAssertEqual(steps.max() ?? 0, DictationLevel.barsPerSecond, accuracy: 2)
  }

  @MainActor
  func testMicrophoneDenialReturnsToTheDraftWithSettingsRecovery() async throws {
    let provider = DictationProvider()
    let model = NativeDictationModel(provider: provider, microphonePermission: { false })
    model.start()
    try await eventually { model.state == .idle }
    XCTAssertEqual(model.permissionError, .microphoneDenied)
    XCTAssertNotNil(model.error)
    XCTAssertNil(model.completedText)
    XCTAssertTrue(provider.files.isEmpty)
    model.start()
    XCTAssertNil(model.permissionError)
    XCTAssertNil(model.error)
    model.cancel()
  }

  @MainActor
  func testCanceledMicrophonePermissionPromptCannotStartRecording() async throws {
    let provider = DictationProvider()
    var permission: CheckedContinuation<Bool, Never>?
    let model = NativeDictationModel(
      provider: provider,
      microphonePermission: { await withCheckedContinuation { permission = $0 } })
    model.start()
    try await eventually { permission != nil }
    XCTAssertEqual(model.state, .preparing)
    model.cancel()
    permission?.resume(returning: true)
    for _ in 0..<10 { await Task.yield() }
    XCTAssertEqual(model.state, .idle)
    XCTAssertNil(model.permissionError)
    XCTAssertNil(model.error)
    XCTAssertNil(model.completedText)
  }

  @MainActor
  func testSendingUploadsTheRecordingAndCompletesWithItsTranscript() async throws {
    let provider = DictationProvider()
    provider.transcripts = [.success(" Review this draft. ")]
    let model = recordingModel(provider)
    model.start()
    try await eventually { model.state == .recording }
    model.finish(sending: true)
    XCTAssertEqual(model.state, .transcribing)
    try await eventually { model.completedText != nil }
    XCTAssertEqual(model.completedText, "Review this draft.")
    XCTAssertTrue(model.sendsWhenDone)
    XCTAssertEqual(model.state, .idle)
    XCTAssertEqual(provider.uploads, [Data("audio".utf8)])
    XCTAssertFalse(FileManager.default.fileExists(atPath: provider.files[0].path))
  }

  @MainActor
  func testFailedUploadKeepsTheRecordingAndRetrySendsItAgain() async throws {
    let provider = DictationProvider()
    provider.transcripts = [
      .failure(QMError.message("Could not transcribe the recording. Please try again.")),
      .success("Second try"),
    ]
    let model = recordingModel(provider)
    model.start()
    try await eventually { model.state == .recording }
    model.finish()
    try await eventually { model.state == .retry }
    XCTAssertEqual(model.error, "Could not transcribe the recording. Please try again.")
    XCTAssertFalse(model.retryRecordsAgain)
    XCTAssertNil(model.completedText)
    model.retry()
    try await eventually { model.completedText != nil }
    XCTAssertEqual(model.completedText, "Second try")
    XCTAssertFalse(model.sendsWhenDone)
    XCTAssertEqual(provider.uploads, [Data("audio".utf8), Data("audio".utf8)])
    XCTAssertEqual(Set(provider.files).count, 1)
  }

  @MainActor
  func testEmptyTranscriptOffersToRecordAgain() async throws {
    let provider = DictationProvider()
    provider.transcripts = [.success("  ")]
    let model = recordingModel(provider)
    model.start()
    try await eventually { model.state == .recording }
    model.finish()
    try await eventually { model.state == .retry }
    XCTAssertTrue(model.retryRecordsAgain)
    XCTAssertEqual(model.error, "No speech was detected. Try recording again.")
    model.retry()
    try await eventually { model.state == .recording }
    XCTAssertNil(model.error)
    XCTAssertFalse(model.retryRecordsAgain)
    XCTAssertEqual(Set(provider.files).count, 1)
    model.cancel()
  }

  @MainActor
  func testWorkspaceProviderUploadsTheRecordingAndReadsTheTranscript() async throws {
    let server = NativeRouteProtocol.Server()
    let provider = WorkspaceSpeechToTextProvider(
      client: server.client([
        "GET /api/dictation": [
          .init(body: #"{"enabled":true,"provider":"OpenAI"}"#),
          .init(body: #"{"enabled":false,"provider":null}"#),
        ],
        "POST /api/dictation": [.init(body: #"{"text":"Review this draft."}"#)],
      ]))
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(
      "qm-dictation-\(UUID().uuidString).m4a")
    defer { try? FileManager.default.removeItem(at: url) }
    try Data("audio".utf8).write(to: url)
    try await provider.availability()
    let transcript = try await provider.transcribe(file: url)
    XCTAssertEqual(transcript, "Review this draft.")
    let upload = try XCTUnwrap(server.calls(to: "POST /api/dictation").first)
    XCTAssertEqual(upload.body, Data("audio".utf8))
    XCTAssertEqual(upload.headers["Content-Type"], "audio/mp4")
    do {
      try await provider.availability()
      XCTFail("A workspace without dictation must not look available")
    } catch {
      XCTAssertEqual(error.localizedDescription, "Dictation is not enabled for this account.")
    }
  }

  func testLevelDrawsTwentyBarsASecondAgainstTheLoudestRecentSound() throws {
    let meter = DictationLevel()
    meter.update(try tone(amplitude: 0, frames: 4_800))
    XCTAssertEqual(meter.read(last: 8).bars, [0, 0])
    meter.update(try tone(amplitude: 0.2, frames: 3_600))
    XCTAssertEqual(meter.read(last: 8).count, 3)
    meter.update(try tone(amplitude: 0.2, frames: 6_000))
    let loud = meter.read(last: 1)
    XCTAssertEqual(loud.count, 6)
    XCTAssertGreaterThan(loud.bars[0], 0.9)
    meter.update(try tone(amplitude: 0.05, frames: 24_000))
    let quieter = meter.read(last: 4)
    XCTAssertEqual(quieter.count, 16)
    XCTAssertEqual(quieter.bars.count, 4)
    XCTAssertEqual(quieter.bars[3], 0.15, accuracy: 0.05)
  }

  func testRecordingIsAnAACFileThatStaysClosedOnceFinished() throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(
      "qm-dictation-\(UUID().uuidString).m4a")
    defer { try? FileManager.default.removeItem(at: url) }
    let buffer = try tone(amplitude: 0.25, frames: 48_000)
    let recording = try DictationRecording(url: url, format: buffer.format)
    try recording.write(buffer)
    recording.finish()
    try recording.write(buffer)
    let saved = try AVAudioFile(forReading: url)
    XCTAssertEqual(saved.fileFormat.settings[AVFormatIDKey] as? UInt32, kAudioFormatMPEG4AAC)
    XCTAssertEqual(Double(saved.length), 48_000, accuracy: 4_096)
  }

  @MainActor
  private func recordingModel(_ provider: DictationProvider) -> NativeDictationModel {
    NativeDictationModel(
      provider: provider, microphonePermission: { true },
      startAudio: { url, _, _ in
        try Data("audio".utf8).write(to: url)
        return {}
      })
  }

  private func tone(amplitude: Float, frames: AVAudioFrameCount) throws -> AVAudioPCMBuffer {
    let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
    let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames))
    buffer.frameLength = frames
    let samples = try XCTUnwrap(buffer.floatChannelData?.pointee)
    for index in 0..<Int(frames) { samples[index] = amplitude }
    return buffer
  }
}

@MainActor
private final class DictationProvider: SpeechToTextProvider {
  var unavailable: (any Error)?
  var transcripts: [Result<String, any Error>] = []
  var files: [URL] = []
  var uploads: [Data] = []
  var availabilityChecks = 0

  func availability() async throws {
    availabilityChecks += 1
    if let unavailable { throw unavailable }
  }

  func transcribe(file: URL) async throws -> String {
    files.append(file)
    uploads.append(try Data(contentsOf: file))
    return try transcripts.removeFirst().get()
  }
}
