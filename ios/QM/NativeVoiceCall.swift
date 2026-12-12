import AVFAudio
import CallKit
@preconcurrency import WebRTC

struct NativeVoiceCallStartError: LocalizedError, Equatable {
  let code: Int?

  var errorDescription: String? {
    if let code { return "iOS couldn’t start the QM call (CallKit error \(code))." }
    return "iOS couldn’t start the QM call. Try again."
  }
}

@MainActor
final class NativeVoiceCall: NSObject, CXProviderDelegate {
  static let shared = NativeVoiceCall()

  var onEnd: () -> Void = {}
  var onMute: (Bool) -> Void = { _ in }
  var onHold: (Bool) -> Void = { _ in }
  private(set) var active: UUID?
  private let provider: CXProvider
  private let controller = CXCallController()

  override private init() {
    let configuration = CXProviderConfiguration()
    configuration.supportsVideo = false
    configuration.maximumCallGroups = 1
    configuration.maximumCallsPerCallGroup = 1
    configuration.supportedHandleTypes = [.generic]
    configuration.includesCallsInRecents = false
    provider = CXProvider(configuration: configuration)
    super.init()
    provider.setDelegate(self, queue: nil)
  }

  func start(id: UUID) async throws {
    guard active == nil else { throw NativeVoiceCallStartError(code: nil) }
    let audio = RTCAudioSession.sharedInstance()
    audio.useManualAudio = true
    audio.isAudioEnabled = false
    active = id
    let action = CXStartCallAction(call: id, handle: CXHandle(type: .generic, value: "QM"))
    action.isVideo = false
    let transaction = CXTransaction(action: action)
    let failure: Error? = await withCheckedContinuation { continuation in
      Self.request(controller, transaction) { continuation.resume(returning: $0) }
    }
    if failure == nil, active == id { return }
    if let failure { Log.background.failure("Voice system call", failure) }
    if active == id { active = nil }
    if active == nil { audio.useManualAudio = false }
    if let failure { throw NativeVoiceCallStartError(code: (failure as NSError).code) }
    throw CancellationError()
  }

  func connected() {
    guard let active else { return }
    provider.reportOutgoingCall(with: active, connectedAt: nil)
  }

  func setMuted(_ muted: Bool) {
    guard let active else { return }
    Self.request(
      controller, CXTransaction(action: CXSetMutedCallAction(call: active, muted: muted))
    ) {
      if let error = $0 { Log.background.failure("Voice system call mute", error) }
    }
  }

  func end() {
    guard let id = active else { return }
    active = nil
    Self.request(controller, CXTransaction(action: CXEndCallAction(call: id))) { error in
      guard let error else { return }
      Log.background.failure("Voice system call end", error)
      Task { @MainActor in
        NativeVoiceCall.shared.provider.reportCall(with: id, endedAt: nil, reason: .remoteEnded)
      }
    }
    stopAudio()
  }

  private func stopAudio() {
    let audio = RTCAudioSession.sharedInstance()
    audio.isAudioEnabled = false
    audio.useManualAudio = false
  }

  nonisolated private static func request(
    _ controller: CXCallController, _ transaction: CXTransaction,
    completion: @escaping @Sendable (Error?) -> Void
  ) {
    controller.request(transaction, completion: completion)
  }

  nonisolated func providerDidReset(_ provider: CXProvider) {
    MainActor.assumeIsolated {
      guard active != nil else { return }
      active = nil
      stopAudio()
      onEnd()
    }
  }

  nonisolated func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
    let id = action.callUUID
    guard MainActor.assumeIsolated({ id == active }) else { return action.fail() }
    provider.reportOutgoingCall(with: id, startedConnectingAt: nil)
    action.fulfill()
  }

  nonisolated func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
    let id = action.callUUID
    MainActor.assumeIsolated {
      guard id == active else { return }
      active = nil
      stopAudio()
      onEnd()
    }
    action.fulfill()
  }

  nonisolated func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
    let id = action.callUUID
    let muted = action.isMuted
    MainActor.assumeIsolated {
      if id == active { onMute(muted) }
    }
    action.fulfill()
  }

  nonisolated func provider(_ provider: CXProvider, perform action: CXSetHeldCallAction) {
    let id = action.callUUID
    let held = action.isOnHold
    MainActor.assumeIsolated {
      if id == active { onHold(held) }
    }
    action.fulfill()
  }

  nonisolated func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
    MainActor.assumeIsolated {
      let audio = RTCAudioSession.sharedInstance()
      audio.audioSessionDidActivate(audioSession)
      audio.isAudioEnabled = true
    }
  }

  nonisolated func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
    MainActor.assumeIsolated {
      let audio = RTCAudioSession.sharedInstance()
      audio.isAudioEnabled = false
      audio.audioSessionDidDeactivate(audioSession)
    }
  }
}
