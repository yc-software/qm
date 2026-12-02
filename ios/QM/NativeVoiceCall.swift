import AVFAudio
import CallKit
@preconcurrency import WebRTC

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

  func start() async -> Bool {
    let id = UUID()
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
    if failure == nil, active == id { return true }
    if let failure { Log.background.failure("Voice system call", failure) }
    if active == id { active = nil }
    audio.useManualAudio = false
    audio.isAudioEnabled = true
    return false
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
      onEnd()
    }
  }

  nonisolated func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
    MainActor.assumeIsolated {
      guard action.callUUID == active else { return action.fail() }
      provider.reportOutgoingCall(with: action.callUUID, startedConnectingAt: nil)
      action.fulfill()
    }
  }

  nonisolated func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
    MainActor.assumeIsolated {
      if action.callUUID == active {
        active = nil
        onEnd()
      }
      action.fulfill()
    }
  }

  nonisolated func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
    MainActor.assumeIsolated {
      if action.callUUID == active { onMute(action.isMuted) }
      action.fulfill()
    }
  }

  nonisolated func provider(_ provider: CXProvider, perform action: CXSetHeldCallAction) {
    MainActor.assumeIsolated {
      if action.callUUID == active { onHold(action.isOnHold) }
      action.fulfill()
    }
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
