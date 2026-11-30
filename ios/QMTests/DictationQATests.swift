import AVFAudio
import SwiftUI
import XCTest

@testable import QM

final class DictationQATests: XCTestCase {
  private static let output = URL(fileURLWithPath: "/tmp/qm-dictation-qa")

  @MainActor
  func testRecordThePanelWhileSpeechPlays() async throws {
    try FileManager.default.createDirectory(at: Self.output, withIntermediateDirectories: true)
    let speech = try speechAt48k()
    for dark in [false, true] {
      try await record(speech: speech, dark: dark)
    }
  }

  func testWriteSpeechThroughTheRecordingPath() throws {
    try FileManager.default.createDirectory(at: Self.output, withIntermediateDirectories: true)
    let speech = try speechAt48k()
    let url = Self.output.appendingPathComponent("dictation.m4a")
    try? FileManager.default.removeItem(at: url)
    let recording = try DictationRecording(url: url, format: speech.format)
    let meter = DictationLevel()
    let tap = dictationAudioTap(recording: recording, meter: meter) { XCTFail($0) }
    for start in stride(from: 0, to: Int(speech.frameLength), by: 4_800) {
      tap(
        try chunk(of: speech, at: start),
        AVAudioTime(sampleTime: AVAudioFramePosition(start), atRate: 48_000))
    }
    recording.finish()
    let saved = try AVAudioFile(forReading: url)
    let report =
      "frames in \(speech.frameLength), frames out \(saved.length), "
      + "format \(saved.fileFormat.settings), bars \(meter.read().count), "
      + "bytes \(try Data(contentsOf: url).count)\n"
    try report.write(
      to: Self.output.appendingPathComponent("dictation.txt"), atomically: true, encoding: .utf8)
    let bars = meter.read().bars.map { String(format: "%.3f", $0) }.joined(separator: " ")
    try bars.write(
      to: Self.output.appendingPathComponent("bars.txt"), atomically: true, encoding: .utf8)
  }

  @MainActor
  private func record(speech: AVAudioPCMBuffer, dark: Bool) async throws {
    let name = dark ? "dark" : "light"
    let box = MeterBox()
    let provider = SlowProvider()
    let model = NativeDictationModel(
      provider: provider, microphonePermission: { true },
      startAudio: { url, meter, _ in
        Thread.sleep(forTimeInterval: 1.2)
        box.set(meter)
        try Data("audio".utf8).write(to: url)
        return {}
      })
    let scene = try XCTUnwrap(
      UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let window = UIWindow(windowScene: scene)
    let host = UIHostingController(rootView: DictationStage(model: model))
    host.overrideUserInterfaceStyle = dark ? .dark : .light
    window.rootViewController = host
    window.makeKeyAndVisible()
    defer { window.isHidden = true }
    var log: [String] = []
    func mark(_ label: String) { log.append("\(label) \(Date().timeIntervalSince1970)") }
    func shoot(_ label: String) throws {
      let size = CGSize(width: host.view.bounds.width, height: 300)
      let format = UIGraphicsImageRendererFormat()
      format.scale = 3
      let image = UIGraphicsImageRenderer(size: size, format: format).image { _ in
        host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true)
      }
      try XCTUnwrap(image.pngData()).write(
        to: Self.output.appendingPathComponent("\(name)-\(label).png"))
    }
    try await Task.sleep(for: .milliseconds(800))
    mark("open")
    model.start()
    try await Task.sleep(for: .milliseconds(800))
    try shoot("0-preparing")
    while model.state != .recording { try await Task.sleep(for: .milliseconds(10)) }
    let meter = try XCTUnwrap(box.meter)
    let clock = ContinuousClock()
    let started = clock.now
    func elapsed() -> Double {
      let duration = clock.now - started
      return Double(duration.components.seconds) + Double(duration.components.attoseconds) / 1e18
    }
    var fed = 0
    let lead = 48_000
    let total = lead + Int(speech.frameLength) + 24_000
    var stills = [3.0, 5.0, 7.5, 10.0, 12.0]
    while fed < total {
      let now = elapsed()
      let due = min(total, Int(now * 48_000))
      while fed + 4_800 <= due {
        meter.update(try chunk(of: speech, at: fed - lead))
        fed += 4_800
      }
      if due == total { break }
      if let next = stills.first, now >= next {
        stills.removeFirst()
        try shoot("1-recording-\(String(format: "%04.1f", next))")
      }
      try await Task.sleep(for: .milliseconds(8))
    }
    model.finish(sending: true)
    try await Task.sleep(for: .milliseconds(900))
    try shoot("2-transcribing-a")
    try await Task.sleep(for: .milliseconds(450))
    try shoot("2-transcribing-b")
    while model.state == .transcribing { try await Task.sleep(for: .milliseconds(20)) }
    XCTAssertEqual(model.completedText, "Ask not what your country can do for you.")
    try await Task.sleep(for: .milliseconds(700))
    mark("close")
    provider.fails = true
    model.start()
    while model.state != .recording { try await Task.sleep(for: .milliseconds(20)) }
    let again = try XCTUnwrap(box.meter)
    for start in stride(from: 0, to: 150_000, by: 4_800) {
      again.update(try chunk(of: speech, at: start))
    }
    try await Task.sleep(for: .milliseconds(3_200))
    model.stop()
    try await Task.sleep(for: .milliseconds(600))
    try shoot("3-stopped")
    model.finish()
    while model.state == .transcribing { try await Task.sleep(for: .milliseconds(50)) }
    try await Task.sleep(for: .milliseconds(600))
    try shoot("4-retry")
    model.cancel()
    try log.joined(separator: "\n").write(
      to: Self.output.appendingPathComponent("\(name).txt"), atomically: true, encoding: .utf8)
  }

  private func speechAt48k() throws -> AVAudioPCMBuffer {
    let file = try AVAudioFile(forReading: URL(fileURLWithPath: "/tmp/jfk.wav"))
    let source = try XCTUnwrap(
      AVAudioPCMBuffer(
        pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)))
    try file.read(into: source)
    let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
    let converter = try XCTUnwrap(AVAudioConverter(from: file.processingFormat, to: format))
    let capacity = AVAudioFrameCount(Double(source.frameLength) * 3) + 4_800
    let result = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity))
    var supplied = false
    var failure: NSError?
    converter.convert(to: result, error: &failure) { _, status in
      if supplied {
        status.pointee = .endOfStream
        return nil
      }
      supplied = true
      status.pointee = .haveData
      return source
    }
    if let failure { throw failure }
    let samples = try XCTUnwrap(result.floatChannelData?.pointee)
    for index in 0..<Int(result.frameLength) { samples[index] *= 0.25 }
    return result
  }

  private func chunk(of buffer: AVAudioPCMBuffer, at start: Int) throws -> AVAudioPCMBuffer {
    let chunk = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: 4_800))
    chunk.frameLength = 4_800
    let target = try XCTUnwrap(chunk.floatChannelData?.pointee)
    let source = try XCTUnwrap(buffer.floatChannelData?.pointee)
    for index in 0..<4_800 {
      let position = start + index
      target[index] =
        position >= 0 && position < Int(buffer.frameLength)
        ? source[position] : 0.0005 * Float.random(in: -1...1)
    }
    return chunk
  }
}

private struct DictationStage: View {
  let model: NativeDictationModel

  var body: some View {
    VStack(spacing: 0) {
      VStack(alignment: .leading, spacing: 6) {
        if model.busy { NativeDictationComposer(model: model) }
        HStack(spacing: 6) {
          NativeDictationDiscardButton(model: model)
          Spacer(minLength: 0)
          NativeDictationSendButton(model: model)
        }
      }
      .padding(8)
      .background {
        if model.busy { NativeDictationGlow(model: model) }
      }
      .composerChrome()
      .padding(.horizontal, 16)
      .padding(.top, 24)
      Spacer(minLength: 0)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(QMTheme.paper)
  }
}

private final class MeterBox: @unchecked Sendable {
  private let lock = NSLock()
  private var value: DictationLevel?
  var meter: DictationLevel? { lock.withLock { value } }
  func set(_ meter: DictationLevel) { lock.withLock { value = meter } }
}

@MainActor
private final class SlowProvider: SpeechToTextProvider {
  var fails = false

  func availability() async throws {}

  func transcribe(file: URL) async throws -> String {
    try await Task.sleep(for: .milliseconds(fails ? 300 : 3_000))
    if fails { throw QMError.message("Could not transcribe the recording. Please try again.") }
    return "Ask not what your country can do for you."
  }
}
