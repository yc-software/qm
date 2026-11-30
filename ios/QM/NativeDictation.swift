import AVFAudio
import Accelerate
import SwiftUI

@MainActor
protocol SpeechToTextProvider {
  func availability() async throws
  func transcribe(file: URL) async throws -> String
}

struct WorkspaceSpeechToTextProvider: SpeechToTextProvider {
  let client: APIClient

  func availability() async throws {
    struct Capability: Decodable { let enabled: Bool }
    let capability: Capability = try await client.fetch("api/dictation")
    guard capability.enabled else {
      throw QMError.message("Dictation is not enabled for this account.")
    }
  }

  func transcribe(file: URL) async throws -> String { try await client.transcribe(file: file) }
}

final class DictationLevel: @unchecked Sendable {
  static let barsPerSecond = 20.0
  private static let quietestCeiling = 0.04
  private static let ceilingFall = 0.995
  private static let silence = 0.08
  private static let swell = 0.6
  private static let settle = 0.3
  private static let kept = 512

  private let lock = NSLock()
  private var energy = 0.0
  private var frames = 0
  private var ceiling = DictationLevel.quietestCeiling
  private var bars: [Double] = []
  private var count = 0

  func update(_ buffer: AVAudioPCMBuffer) {
    guard let samples = buffer.floatChannelData?.pointee else { return }
    let hop = Int(buffer.format.sampleRate / Self.barsPerSecond)
    let total = Int(buffer.frameLength)
    guard hop > 0, total > 0 else { return }
    lock.withLock {
      var offset = 0
      while offset < total {
        let taken = min(hop - frames, total - offset)
        var sum: Float = 0
        vDSP_svesq(
          samples + offset * buffer.stride, vDSP_Stride(buffer.stride), &sum, vDSP_Length(taken))
        energy += Double(sum)
        frames += taken
        offset += taken
        if frames == hop {
          add(rms: (energy / Double(hop)).squareRoot())
          energy = 0
          frames = 0
        }
      }
    }
  }

  private func add(rms: Double) {
    ceiling = max(rms, Self.quietestCeiling, ceiling * Self.ceilingFall)
    let share = max(0, rms / ceiling - Self.silence) / (1 - Self.silence)
    let last = bars.last ?? 0
    bars.append(last + (share - last) * (share > last ? Self.swell : Self.settle))
    count += 1
    if bars.count > 2 * Self.kept { bars.removeFirst(Self.kept) }
  }

  func read() -> (count: Int, bars: [Double]) { lock.withLock { (count, bars) } }
}

final class DictationRecording: @unchecked Sendable {
  private let lock = NSLock()
  private var file: AVAudioFile?

  init(url: URL, format: AVAudioFormat) throws {
    file = try AVAudioFile(
      forWriting: url,
      settings: [
        AVFormatIDKey: kAudioFormatMPEG4AAC,
        AVSampleRateKey: format.sampleRate,
        AVNumberOfChannelsKey: format.channelCount,
      ])
  }

  func write(_ buffer: AVAudioPCMBuffer) throws {
    try lock.withLock {
      if let file { try file.write(from: buffer) }
    }
  }

  func finish() {
    lock.withLock {
      file?.close()
      file = nil
    }
  }
}

private struct DictationAudio: @unchecked Sendable {
  let engine: AVAudioEngine
  let recording: DictationRecording

  func stop() {
    engine.stop()
    engine.inputNode.removeTap(onBus: 0)
    recording.finish()
    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
  }
}

nonisolated func startDictationAudio(
  url: URL, meter: DictationLevel, onError: @escaping @Sendable (String) -> Void
) throws -> @Sendable () -> Void {
  let session = AVAudioSession.sharedInstance()
  try session.setCategory(
    .playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothHFP])
  try session.setActive(true)
  do {
    let engine = AVAudioEngine()
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else {
      throw QMError.message("Could not prepare the microphone.")
    }
    let recording = try DictationRecording(url: url, format: format)
    try FileManager.default.setAttributes(
      [.protectionKey: FileProtectionType.complete], ofItemAtPath: url.path)
    let tap = dictationAudioTap(recording: recording, meter: meter, onError: onError)
    input.installTap(onBus: 0, bufferSize: 4096, format: format, block: tap)
    engine.prepare()
    do {
      try engine.start()
    } catch {
      input.removeTap(onBus: 0)
      throw error
    }
    let audio = DictationAudio(engine: engine, recording: recording)
    return { audio.stop() }
  } catch {
    try? session.setActive(false, options: .notifyOthersOnDeactivation)
    throw error
  }
}

func dictationAudioTap(
  recording: DictationRecording, meter: DictationLevel,
  onError: @escaping @Sendable (String) -> Void
) -> AVAudioNodeTapBlock {
  { buffer, _ in
    do {
      try recording.write(buffer)
    } catch {
      onError(error.localizedDescription)
    }
    meter.update(buffer)
  }
}

@MainActor @Observable
final class NativeDictationModel {
  enum State { case idle, preparing, recording, ready, transcribing, retry }
  typealias AudioStart =
    @Sendable (URL, DictationLevel, @escaping @Sendable (String) -> Void) throws
    -> @Sendable () -> Void

  private(set) var state = State.idle
  private(set) var meter = DictationLevel()
  private(set) var startedAt: Date?
  private(set) var stoppedAt: Date?
  private(set) var completedText: String?
  private(set) var sendsWhenDone = false
  private(set) var retryRecordsAgain = false
  private(set) var permissionError: NativeAudioPermissionError?
  var error: String?
  var busy: Bool { state != .idle }
  var canFinish: Bool { state == .recording || state == .ready }
  var level: Double { meter.read().bars.last ?? 0 }
  private let provider: any SpeechToTextProvider
  private let microphonePermission: @MainActor () async -> Bool
  private let startAudio: AudioStart
  private var stopAudio: (@Sendable () -> Void)?
  private var file: URL?
  private var operation: Task<Void, Never>?
  private var revision = UUID()

  init(
    provider: any SpeechToTextProvider,
    microphonePermission: @escaping @MainActor () async -> Bool = {
      await AVAudioApplication.requestRecordPermission()
    },
    startAudio: @escaping AudioStart = startDictationAudio
  ) {
    self.provider = provider
    self.microphonePermission = microphonePermission
    self.startAudio = startAudio
  }

  func start() {
    guard state == .idle else { return }
    completedText = nil
    sendsWhenDone = false
    retryRecordsAgain = false
    error = nil
    permissionError = nil
    startedAt = nil
    stoppedAt = nil
    let meter = DictationLevel()
    self.meter = meter
    state = .preparing
    let current = UUID()
    revision = current
    let startAudio = startAudio
    operation = Task { [self] in
      do {
        try await provider.availability()
        guard current == revision, !Task.isCancelled else { return }
        guard await microphonePermission() else {
          throw NativeAudioPermissionError.microphoneDenied
        }
        guard current == revision, !Task.isCancelled else { return }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(
          "qm-dictation-\(UUID().uuidString).m4a")
        file = url
        let onError: @Sendable (String) -> Void = { [weak self] message in
          Task { @MainActor [weak self] in
            guard let self, current == self.revision else { return }
            self.cancel()
            self.error = message
          }
        }
        let stopAudio = try await Task.detached(priority: .userInitiated) {
          try startAudio(url, meter, onError)
        }.value
        guard current == revision, !Task.isCancelled else {
          stopAudio()
          return
        }
        self.stopAudio = stopAudio
        startedAt = .now
        state = .recording
        operation = nil
      } catch {
        guard current == revision, !Task.isCancelled else { return }
        cancel()
        self.error = error.localizedDescription
        permissionError = error as? NativeAudioPermissionError
      }
    }
  }

  func finish(sending: Bool = false) {
    guard canFinish else { return }
    sendsWhenDone = sending
    stopRecording()
    state = .transcribing
    transcribe()
  }

  func stop() {
    guard state == .recording else { return }
    state = .ready
    stopRecording()
  }

  func retry() {
    guard state == .retry else { return }
    if retryRecordsAgain {
      cancel()
      start()
      return
    }
    state = .transcribing
    error = nil
    transcribe()
  }

  private func transcribe() {
    guard let file else {
      cancel()
      return
    }
    let current = revision
    operation = Task {
      do {
        let text = try await provider.transcribe(file: file).trimmingCharacters(
          in: .whitespacesAndNewlines)
        guard current == revision, !Task.isCancelled else { return }
        guard !text.isEmpty else {
          retryRecordsAgain = true
          throw QMError.message("No speech was detected. Try recording again.")
        }
        cancel()
        completedText = text
      } catch {
        guard current == revision, !Task.isCancelled else { return }
        state = .retry
        self.error = error.localizedDescription
      }
    }
  }

  func cancel() {
    revision = UUID()
    operation?.cancel()
    operation = nil
    stopRecording()
    if let file { try? FileManager.default.removeItem(at: file) }
    file = nil
    state = .idle
    error = nil
    permissionError = nil
  }

  private func stopRecording() {
    guard let stopAudio else { return }
    self.stopAudio = nil
    stopAudio()
    stoppedAt = .now
  }

  static func appending(_ transcript: String, to draft: String) -> String {
    let text = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return draft }
    guard !draft.isEmpty else { return text }
    return draft + (draft.last?.isWhitespace == true ? "" : " ") + text
  }
}
