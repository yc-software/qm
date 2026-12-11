import AVFAudio
import Combine
import CryptoKit
import SwiftUI
@preconcurrency import WebRTC
import os

struct NativeVoiceFragment: Identifiable {
  let id = UUID()
  let role: String
  var text: String
  let start: Double
  var end: Double
}
enum NativeVoiceTimelineContent {
  case speech(NativeVoiceFragment)
  case activity(NativeWorkItem, run: String)
  case status(String)
  case result(String)
}
struct NativeVoiceTimelineItem: Identifiable {
  let id = UUID()
  var content: NativeVoiceTimelineContent
}
struct NativeVoiceTranscript {
  var items: [NativeVoiceTimelineItem] = []
  var fragments: [NativeVoiceFragment] {
    items.compactMap { if case .speech(let fragment) = $0.content { fragment } else { nil } }
  }
  private var eventIDs: Set<String> = []
  private var activity: [String: UUID] = [:]
  private var liveRuns: Set<String> = []
  private var worked: [UUID: Double] = [:]
  var messages: [(user: Bool, text: String)] {
    items.compactMap { item -> (user: Bool, text: String)? in
      switch item.content {
      case .speech(let fragment): return (user: fragment.role == "You", text: fragment.text)
      case .activity, .status, .result: return nil
      }
    }
  }
  var sections: [NativeChatTranscriptSection] {
    let timeline = items.map { item -> NativeChatTimelineItem in
      let id = item.id.uuidString
      func message(_ role: String, _ text: String, notice: ChatNotice? = nil)
        -> NativeChatTimelineItem
      {
        NativeChatTimelineItem(
          id: id,
          content: .message(ChatMessage(id: id, role: role, text: text, notice: notice)),
          runID: nil, sequence: nil)
      }
      switch item.content {
      case .speech(let fragment):
        return message(fragment.role == "You" ? "user" : "assistant", fragment.text)
      case .activity(let work, let run):
        return NativeChatTimelineItem(
          id: id, content: .work(work), runID: run, sequence: work.entry.seq,
          active: liveRuns.contains(run), workDuration: worked[item.id])
      case .status(let text): return message("notice", "", notice: .status(text))
      case .result(let text): return message("assistant", text)
      }
    }
    let active = timeline.last?.runID.flatMap { liveRuns.contains($0) ? $0 : nil } ?? liveRuns.min()
    return NativeChatTranscriptSection.grouped(
      timeline, activeRunID: active, status: active == nil ? nil : .working)
  }
  mutating func beginRun(_ runID: String) {
    liveRuns.insert(runID)
  }
  mutating func finishRun(_ runID: String, worked seconds: Double?) {
    liveRuns.remove(runID)
    let last = items.last {
      if case .activity(_, let run) = $0.content { run == runID } else { false }
    }
    if let last { worked[last.id] = seconds }
  }
  mutating func endRuns() {
    liveRuns = []
  }
  mutating func appendStatus(_ text: String) {
    appendItem(.status(text))
  }
  mutating func appendResult(_ text: String) {
    appendItem(.result(text))
  }
  mutating func appendActivity(_ entries: [Item], runID: String) {
    for work in NativeWorkItem.items(entries) where !work.isThinking {
      let key = "\(runID):\(work.id)"
      if let id = activity[key] {
        guard let index = items.firstIndex(where: { $0.id == id }) else { continue }
        items[index].content = .activity(work, run: runID)
      } else {
        let item = NativeVoiceTimelineItem(content: .activity(work, run: runID))
        activity[key] = item.id
        appendItem(item)
      }
    }
  }
  private mutating func appendItem(_ content: NativeVoiceTimelineContent) {
    appendItem(NativeVoiceTimelineItem(content: content))
  }
  private mutating func appendItem(_ item: NativeVoiceTimelineItem) {
    items.append(item)
    if items.count > 200 { items.removeFirst() }
  }
  mutating func append(_ event: [String: Any]) -> Bool {
    let type = event["type"] as? String
    guard type == "session.input_transcript.delta" || type == "session.output_transcript.delta",
      let text = event["delta"] as? String, let start = event["start_ms"] as? Double,
      let end = event["end_ms"] as? Double, start.isFinite, end.isFinite, start >= 0, end >= start
    else { return false }
    if let id = event["event_id"] as? String, !eventIDs.insert(id).inserted { return false }
    let role = type == "session.input_transcript.delta" ? "You" : "QM"
    if let last = items.last, case .speech(var fragment) = last.content,
      fragment.role == role, start >= fragment.start, start - fragment.end <= 1500,
      fragment.text.count + text.count <= 8000
    {
      fragment.text += text
      fragment.end = max(fragment.end, end)
      items[items.count - 1].content = .speech(fragment)
    } else {
      appendItem(
        .speech(.init(role: role, text: String(text.prefix(8000)), start: start, end: end)))
    }
    return true
  }
}

struct NativeVoiceOption: Decodable, Identifiable, Hashable {
  let id: String
  let name: String
  let description: String
}

@MainActor
enum NativeVoiceSessions {
  struct Saved {
    let threadRef: String
    let scopeID: String
    let transcript: NativeVoiceTranscript
  }
  static var saved: [String: Saved] = [:]
}

@MainActor @Observable
final class NativeVoiceModel: NSObject {
  let client: APIClient
  var conversation: Conversation?
  var available = false
  var status = "Checking voice availability…"
  private(set) var permissionError: NativeAudioPermissionError?
  private(set) var callStartError: NativeVoiceCallStartError?
  var connected = false
  var connecting = false
  var stopping = false
  var muted = false
  var taskStatus: String?
  var transcript = NativeVoiceTranscript()
  private(set) var voices: [NativeVoiceOption] = []
  private(set) var voice = ""
  private var factory: RTCPeerConnectionFactory?
  private var peer: RTCPeerConnection?
  private var channel: RTCDataChannel?
  private var microphone: RTCAudioTrack?
  private var systemCallID: UUID?
  private var audioObservers: Set<AnyCancellable> = []
  private var bridge = NativeVoiceBridge()
  private(set) var revision = UUID()
  private var monitor: Task<Void, Never>?
  private var tasks: [Task<Void, Never>] = []
  private var followed: Set<String> = []
  private var closingStatus = "Conversation ended. QM tasks remain in your history."
  private var audioInterrupted = false
  private var audioPaused = false
  private var threadRef = ""
  private var scopeID = ""
  private var user = ""
  private var resuming = false
  private let microphonePermission: @MainActor () async -> Bool
  init(
    client: APIClient, conversation: Conversation?,
    microphonePermission: @escaping @MainActor () async -> Bool = {
      await AVAudioApplication.requestRecordPermission()
    }
  ) {
    self.client = client
    self.conversation = conversation
    self.microphonePermission = microphonePermission
  }
  func load() async {
    do {
      struct Capability: Decodable {
        let enabled: Bool
        let voice: String?
        let voices: [NativeVoiceOption]?
      }
      async let identity: Identity = try await client.fetch("me")
      async let capability: Capability = try await client.fetch("api/voice")
      let (me, settings) = try await (identity, capability)
      try Task.checkCancellation()
      user = me.user
      available = settings.enabled
      voices = settings.voices ?? []
      voice = settings.voice ?? ""
      if threadRef.isEmpty, transcript.items.isEmpty,
        let saved = NativeVoiceSessions.saved[sessionKey]
      {
        threadRef = saved.threadRef
        scopeID = saved.scopeID
        transcript = saved.transcript
      }
      guard !connecting, !connected else { return }
      status =
        !available
        ? "Voice is not enabled for this account."
        : transcript.items.isEmpty ? "Ready when you are." : "Tap to pick up where you left off."
    } catch { if !Task.isCancelled { status = error.localizedDescription } }
  }
  private var sessionKey: String { conversation?.threadRef ?? "voice:\(user)" }
  var canStartOver: Bool {
    conversation == nil && !connecting && !connected && !stopping && !transcript.items.isEmpty
  }
  func startOver() {
    guard canStartOver else { return }
    NativeVoiceSessions.saved[sessionKey] = nil
    threadRef = ""
    scopeID = ""
    transcript = NativeVoiceTranscript()
    taskStatus = nil
    status = available ? "Ready when you are." : status
  }
  func chooseVoice(_ id: String) async {
    guard id != voice, voices.contains(where: { $0.id == id }) else { return }
    let previous = voice
    voice = id
    struct Choice: Decodable { let voice: String }
    do {
      let choice: Choice = try await client.fetch("api/voice", body: ["voice": id], method: "PUT")
      voice = choice.voice
    } catch {
      voice = previous
      status = "Could not change the voice: \(error.localizedDescription)"
    }
  }
  private func remember() {
    guard !threadRef.isEmpty else { return }
    NativeVoiceSessions.saved[sessionKey] = .init(
      threadRef: threadRef, scopeID: scopeID, transcript: transcript)
  }
  func start() async {
    guard available, !connecting, !connected, !stopping else { return }
    guard NativeVoiceCall.shared.active == nil else {
      status = "A QM call is already active."
      return
    }
    cleanup()
    permissionError = nil
    callStartError = nil
    closingStatus = "Conversation ended. QM tasks remain in your history."
    audioInterrupted = false
    audioPaused = false
    let current = UUID()
    revision = current
    connecting = true
    status = ""
    muted = false
    taskStatus = nil
    resuming = !transcript.items.isEmpty
    bridge = NativeVoiceBridge()
    followed = []
    if threadRef.isEmpty {
      threadRef =
        conversation?.threadRef ?? "web:\(user):voice-\(UUID().uuidString.lowercased())"
      scopeID = conversation?.scopeId ?? "personal:\(user)"
    }
    remember()
    do {
      guard await microphonePermission() else {
        throw NativeAudioPermissionError.microphoneDenied
      }
      guard current == revision && !Task.isCancelled else { return }
      let rtcAudio = RTCAudioSessionConfiguration.webRTC()
      rtcAudio.categoryOptions.insert(.defaultToSpeaker)
      RTCAudioSessionConfiguration.setWebRTC(rtcAudio)
      let audio = AVAudioSession.sharedInstance()
      try audio.setCategory(
        .playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetoothHFP])
      try await startSystemCall()
      guard current == revision && !Task.isCancelled else {
        if current == revision { cleanup() }
        return
      }
      observeAudio()
      RTCInitializeSSL()
      let factory = RTCPeerConnectionFactory()
      self.factory = factory
      let configuration = RTCConfiguration()
      configuration.sdpSemantics = .unifiedPlan
      guard
        let peer = factory.peerConnection(
          with: configuration,
          constraints: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil),
          delegate: self)
      else { throw QMError.message("Could not create a voice connection.") }
      self.peer = peer
      let audioSource = factory.audioSource(
        with: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil))
      let track = factory.audioTrack(with: audioSource, trackId: "qm-microphone")
      microphone = track
      peer.add(track, streamIds: ["qm-voice"])
      let dataConfiguration = RTCDataChannelConfiguration()
      guard let channel = peer.dataChannel(forLabel: "oai-events", configuration: dataConfiguration)
      else { throw QMError.message("Could not create the voice event channel.") }
      self.channel = channel
      channel.delegate = self
      let offer: RTCSessionDescription = try await withCheckedThrowingContinuation { continuation in
        peer.offer(
          for: RTCMediaConstraints(
            mandatoryConstraints: ["OfferToReceiveAudio": "true"], optionalConstraints: nil)
        ) { description, error in
          if let error {
            continuation.resume(throwing: error)
          } else if let description {
            continuation.resume(returning: description)
          } else {
            continuation.resume(
              throwing: QMError.message("Voice did not produce a connection offer."))
          }
        }
      }
      try await withCheckedThrowingContinuation {
        (continuation: CheckedContinuation<Void, Error>) in
        peer.setLocalDescription(offer) { error in
          if let error { continuation.resume(throwing: error) } else { continuation.resume() }
        }
      }
      async let briefingText = briefing()
      let deadline = Date().addingTimeInterval(10)
      while peer.iceGatheringState != .complete
        && peer.localDescription?.sdp.contains("a=candidate:") != true && Date() < deadline
      {
        try await Task.sleep(for: .milliseconds(50))
        guard current == revision else { return }
      }
      guard current == revision && !Task.isCancelled else { return }
      guard let sdp = peer.localDescription?.sdp,
        peer.iceGatheringState == .complete || sdp.contains("a=candidate:")
      else {
        throw QMError.message("Voice connection timed out. Try again.")
      }
      struct Session: Decodable {
        struct Transport: Decodable { let sdp: String }
        let transport: Transport
      }
      var body = ["sdp": sdp]
      if let briefing = await briefingText { body["briefing"] = briefing }
      guard current == revision && !Task.isCancelled else { return }
      let result: Session = try await client.fetch("api/voice/sessions", body: body)
      guard current == revision && !Task.isCancelled else { return }
      try await withCheckedThrowingContinuation {
        (continuation: CheckedContinuation<Void, Error>) in
        peer.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: result.transport.sdp)) {
          error in
          if let error { continuation.resume(throwing: error) } else { continuation.resume() }
        }
      }
      updatePlaybackVolume()
      monitor = Task {
        do { try await Task.sleep(for: .seconds(30)) } catch { return }
        if current == revision && !connected { fail("Voice did not connect. Try again.") }
      }
    } catch {
      if current == revision {
        permissionError = error as? NativeAudioPermissionError
        callStartError = error as? NativeVoiceCallStartError
        fail(error.localizedDescription)
      }
    }
  }
  func updatePlaybackVolume() {
    let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
    let gain = outputs.count == 1 && outputs.first?.portType == .builtInSpeaker ? 2.0 : 1.0
    for receiver in peer?.receivers ?? [] {
      (receiver.track as? RTCAudioTrack)?.source.volume = gain
    }
  }
  func routeForProximity() {
    guard connected, !stopping else { return }
    let audio = AVAudioSession.sharedInstance()
    let external = audio.currentRoute.outputs.contains {
      $0.portType != .builtInSpeaker && $0.portType != .builtInReceiver
    }
    guard !external else { return }
    let atEar = UIDevice.current.proximityState
    var options: AVAudioSession.CategoryOptions = [.allowBluetoothHFP]
    if !atEar { options.insert(.defaultToSpeaker) }
    let rtcAudio = RTCAudioSessionConfiguration.webRTC()
    rtcAudio.categoryOptions = options
    RTCAudioSessionConfiguration.setWebRTC(rtcAudio)
    do {
      try audio.setCategory(.playAndRecord, mode: .voiceChat, options: options)
      try audio.overrideOutputAudioPort(atEar ? .none : .speaker)
    } catch { Log.background.failure("Voice proximity route", error) }
    updatePlaybackVolume()
  }
  func toggleMute() {
    setMuted(!muted)
  }
  func setMuted(_ mute: Bool) {
    guard !audioInterrupted, mute != muted else { return }
    if !mute {
      audioPaused = false
      updatePlaybackVolume()
    }
    muted = mute
    microphone?.isEnabled = !muted
    send(bridge.event(muted ? "session.input_audio.mute" : "session.input_audio.unmute"))
    if ownsSystemCall { NativeVoiceCall.shared.setMuted(muted) }
    status = ""
    flushEvents()
  }
  private var ownsSystemCall: Bool {
    systemCallID != nil && NativeVoiceCall.shared.active == systemCallID
  }
  private func startSystemCall() async throws {
    let call = NativeVoiceCall.shared
    guard call.active == nil else { throw NativeVoiceCallStartError(code: nil) }
    let id = UUID()
    systemCallID = id
    call.onEnd = { [weak self] in self?.finish() }
    call.onMute = { [weak self] mute in self?.setMuted(mute) }
    call.onHold = { [weak self] held in
      self?.interruptAudio(
        held
          ? AVAudioSession.InterruptionType.began.rawValue
          : AVAudioSession.InterruptionType.ended.rawValue,
        options: AVAudioSession.InterruptionOptions.shouldResume.rawValue)
    }
    try await call.start(id: id)
  }
  func interruptAudio(_ type: UInt, options: UInt = 0) {
    guard connected, !stopping else { return }
    if type == AVAudioSession.InterruptionType.began.rawValue {
      audioInterrupted = true
      audioPaused = true
      microphone?.isEnabled = false
      status = "Audio interrupted. QM tasks continue."
    } else if type == AVAudioSession.InterruptionType.ended.rawValue {
      audioInterrupted = false
      guard AVAudioSession.InterruptionOptions(rawValue: options).contains(.shouldResume) else {
        muted = true
        send(bridge.event("session.input_audio.mute"))
        status = "Audio paused. Unmute to continue."
        return
      }
      audioPaused = false
      updatePlaybackVolume()
      microphone?.isEnabled = !muted
      status = ""
      flushEvents()
    }
  }
  func headphonesDisconnected() {
    guard connected, !stopping else { return }
    muted = true
    microphone?.isEnabled = false
    send(bridge.event("session.input_audio.mute"))
    status = "Headphones disconnected. Unmute to continue."
  }
  func finish(reason: String = "Conversation ended. QM tasks remain in your history.") {
    guard connecting || connected, !stopping else { return }
    closingStatus = reason
    stopping = true
    connecting = false
    microphone?.isEnabled = false
    for receiver in peer?.receivers ?? [] { receiver.track?.isEnabled = false }
    status = "Ending voice…"
    monitor?.cancel()
    if connected && channel?.readyState == .open {
      send(["type": "session.close"])
      let current = revision
      monitor = Task {
        do { try await Task.sleep(for: .seconds(15)) } catch { return }
        if current == revision { fail("Voice ended. Final session confirmation was unavailable.") }
      }
    } else {
      status = closingStatus
      cleanup()
    }
  }
  private func fail(_ message: String) {
    status = message
    cleanup()
  }
  private func cleanup() {
    revision = UUID()
    monitor?.cancel()
    monitor = nil
    for task in tasks { task.cancel() }
    tasks = []
    microphone?.isEnabled = false
    microphone = nil
    channel?.delegate = nil
    channel?.close()
    channel = nil
    peer?.delegate = nil
    peer?.close()
    peer = nil
    factory = nil
    connecting = false
    connected = false
    stopping = false
    if systemCallID != nil { holdCall(false) }
    audioObservers.removeAll()
    transcript.endRuns()
    remember()
    if ownsSystemCall { NativeVoiceCall.shared.end() }
    systemCallID = nil
  }
  private func observeAudio() {
    let center = NotificationCenter.default
    center.publisher(for: AVAudioSession.interruptionNotification)
      .receive(on: DispatchQueue.main).sink { [weak self] notification in
        MainActor.assumeIsolated {
          guard let type = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt else {
            return
          }
          self?.interruptAudio(
            type, options: notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
          )
        }
      }.store(in: &audioObservers)
    center.publisher(for: AVAudioSession.routeChangeNotification)
      .receive(on: DispatchQueue.main).sink { [weak self] notification in
        MainActor.assumeIsolated {
          self?.updatePlaybackVolume()
          if notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
            == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue
          {
            self?.headphonesDisconnected()
          }
        }
      }.store(in: &audioObservers)
    center.publisher(for: UIDevice.proximityStateDidChangeNotification)
      .receive(on: DispatchQueue.main).sink { [weak self] _ in
        MainActor.assumeIsolated { self?.routeForProximity() }
      }.store(in: &audioObservers)
  }
  private func send(_ event: [String: Any]) {
    guard channel?.readyState == .open,
      let data = try? JSONSerialization.data(withJSONObject: event)
    else { return }
    if channel?.sendData(RTCDataBuffer(data: data, isBinary: false)) != true {
      fail("Voice could not send an event. Check QM before retrying a task.")
    }
  }
  private func receive(_ data: Data) {
    guard peer != nil else { return }
    do {
      guard let event = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw QMError.message("Voice received an unreadable event.")
      }
      if event["type"] as? String == "session.closed" {
        status = closingStatus
        cleanup()
        return
      }
      guard !stopping else { return }
      switch event["type"] as? String {
      case "session.started":
        updatePlaybackVolume()
        connecting = false
        connected = true
        holdCall(true)
        if ownsSystemCall { NativeVoiceCall.shared.connected() }
        status = ""
        monitor?.cancel()
        let current = revision
        monitor = Task {
          do { try await Task.sleep(for: .seconds(20 * 60)) } catch { return }
          if current == revision { finish() }
        }
        tasks.append(Task { await tick(revision: current) })
        tasks.append(Task { await watchThread(revision: current) })
        bridge.say(
          resuming ? NativeVoiceBridge.resumed : NativeVoiceBridge.greeting, delegation: nil)
        flushEvents()
      case "error":
        guard (event["error"] as? [String: Any])?["client_event_id"] is String else {
          return fail("Voice reported an error. Check QM before retrying a task.")
        }
        Log.background.error(
          "Voice update rejected: \(String(describing: event["error"]), privacy: .public)")
        transcript.appendStatus("Voice could not take an update. Results stay in QM.")
      default:
        if (event["type"] as? String)?.hasSuffix("_transcript.delta") == true,
          !transcript.append(event)
        {
          return
        }
        perform(bridge.receive(event, now: Self.clock), revision: revision)
        flushEvents()
      }
    } catch { fail(error.localizedDescription) }
  }
  nonisolated static func submissionKey(revision: UUID, delegation: String?) -> String {
    let source = "\(revision.uuidString.lowercased()):\(delegation ?? UUID().uuidString)"
    return "voice-" + SHA256.hash(data: Data(source.utf8)).hex
  }
  private static var clock: Double { ProcessInfo.processInfo.systemUptime }
  private func holdCall(_ live: Bool) {
    UIApplication.shared.isIdleTimerDisabled = live
    UIDevice.current.isProximityMonitoringEnabled = live
  }
  var canSpeak: Bool { connected && !stopping && !audioPaused }
  private func flushEvents() {
    for event in bridge.takeOutgoing(canSend: canSpeak) { send(event) }
  }
  private func briefing() async -> String? {
    let spoken = transcript.messages
    guard conversation != nil || !spoken.isEmpty else { return nil }
    async let activeRun: ActiveRun? = try await client.fetch(
      "api/runs/active", query: [.init(name: "threadRef", value: threadRef)])
    var messages = spoken
    if messages.isEmpty, let conversation {
      do {
        let history: Transcript = try await client.fetch(
          "api/sessions/\(conversation.id.apiComponent)",
          query: [.init(name: "tailTurns", value: "25")])
        messages = chatMessages(history.items).filter {
          $0.role == "user" || $0.role == "assistant"
        }.map { (user: $0.role == "user", text: $0.text) }
      } catch { Log.background.failure("Voice briefing history", error) }
    }
    let active: ActiveRun?
    do { active = try await activeRun } catch {
      Log.background.failure("Voice briefing active run check", error)
      active = nil
    }
    return NativeVoiceBridge.briefing(messages, working: active?.runId != nil)
  }
  private func perform(_ actions: [NativeVoiceAction], revision current: UUID) {
    for action in actions {
      tasks.append(
        Task {
          switch action {
          case .submit(let text, let delegation):
            await submit(text, delegation: delegation, revision: current)
          case .steer(let text, let delegation, let remark):
            await steer(text, delegation: delegation, remark: remark, revision: current)
          }
        })
    }
  }
  private func tick(revision current: UUID) async {
    while current == revision {
      do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
      guard current == revision else { return }
      perform(bridge.tick(now: Self.clock), revision: current)
      flushEvents()
    }
  }
  private func watchThread(revision current: UUID) async {
    while current == revision && !Task.isCancelled {
      let active: ActiveRun?
      do {
        active = try await client.fetch(
          "api/runs/active", query: [.init(name: "threadRef", value: threadRef)])
      } catch {
        Log.background.failure("Voice active run check", error)
        active = nil
      }
      if let id = active?.runId, !followed.contains(id) {
        await follow(id, delegation: nil, revision: current)
        continue
      }
      do { try await Task.sleep(for: .seconds(2)) } catch { return }
    }
  }
  func submit(_ text: String, delegation: String?, revision current: UUID) async {
    guard current == revision, connected, !stopping, !Task.isCancelled else { return }
    taskStatus = "Sending your request to QM…"
    do {
      let submission: Submission = try await client.fetch(
        "api/turn",
        body: [
          "text": text, "threadRef": threadRef, "scopeId": scopeID,
          "timezone": TimeZone.current.identifier,
          "idempotencyKey": Self.submissionKey(revision: current, delegation: delegation),
          "fastMode": true,
        ])
      guard current == revision, !Task.isCancelled else { return }
      if let id = submission.runId {
        taskStatus = "QM is working on your request…"
        await follow(id, delegation: delegation, revision: current)
      } else {
        guard submission.isTerminalResult else {
          throw QMError.message("Task submission is unconfirmed.")
        }
        report(
          run: nil, delegation: delegation, status: submission.status, reply: submission.reply,
          reason: submission.reason)
      }
    } catch {
      guard current == revision, !Task.isCancelled else { return }
      report(
        run: nil, delegation: delegation, status: "unconfirmed", reply: nil,
        reason: error.localizedDescription)
    }
  }
  func steer(_ text: String, delegation: String?, remark: Bool, revision current: UUID) async {
    guard current == revision, connected, !stopping, !Task.isCancelled else { return }
    guard let run = bridge.activeRun else {
      if !remark { await submit(text, delegation: delegation, revision: current) }
      return
    }
    do {
      let signal: VoiceSignal = try await client.fetch(
        "api/runs/\(run.apiComponent)/signal",
        body: [
          "kind": "steer", "text": text, "threadRef": threadRef, "scopeId": scopeID,
          "remark": remark,
        ],
        accepting: [409])
      guard current == revision, !Task.isCancelled else { return }
      if signal.accepted == true, signal.queuedRunId != nil, remark {
        transcript.appendStatus("Your words will reach QM after its current task")
      } else if signal.accepted == true, let queued = signal.queuedRunId {
        transcript.appendStatus("QM will run this as its own task")
        await follow(queued, delegation: delegation, revision: current)
      } else if signal.accepted == true || signal.replayed == true {
        transcript.appendStatus(remark ? "Passed your words to QM" : "Added to QM's running task")
        bridge.steered(run: run, delegation: delegation, remark: remark)
        flushEvents()
      } else if !remark {
        await submit(text, delegation: delegation, revision: current)
      }
    } catch {
      guard current == revision, !Task.isCancelled, !remark else { return }
      bridge.unconfirmed(delegation: delegation)
      flushEvents()
    }
  }
  func follow(_ runID: String, delegation: String?, revision current: UUID) async {
    guard current == revision else { return }
    if followed.contains(runID) && !bridge.isLive(runID) { return }
    transcript.beginRun(runID)
    if delegation != nil {
      bridge.started(run: runID, delegation: delegation)
      flushEvents()
    } else {
      bridge.observe(run: runID)
    }
    guard followed.insert(runID).inserted else { return }
    var latest: Run?
    var reported = -Double.infinity
    do {
      try await client.stream(runID.apiComponent) { event in
        guard current == revision else { throw CancellationError() }
        guard let run = event.run else { return }
        latest = run
        transcript.appendActivity(run.activity ?? [], runID: runID)
        if Self.clock - reported >= 4,
          let item = NativeWorkItem.items(run.activity ?? []).last(where: { !$0.isThinking })
        {
          reported = Self.clock
          bridge.progress(String(item.label(active: true).prefix(160)), run: runID)
          flushEvents()
        }
      }
    } catch {
      Log.background.failure("Following voice hand-off events", error)
    }
    var failures = 0
    while current == revision && !Task.isCancelled && failures < 3
      && latest.map({ $0.result == nil && $0.status != "done" && $0.status != "failed" }) ?? true
    {
      do {
        if latest != nil || failures > 0 { try await Task.sleep(for: .seconds(1 + failures * 2)) }
        let run: Run = try await client.fetch("api/runs/\(runID.apiComponent)")
        latest = run
        failures = 0
        transcript.appendActivity(run.activity ?? [], runID: runID)
      } catch {
        failures += 1
      }
    }
    guard current == revision, !Task.isCancelled else { return }
    transcript.finishRun(runID, worked: latest?.workDuration)
    if let run = latest, run.result != nil || run.status == "done" || run.status == "failed" {
      report(
        run: runID, delegation: nil, status: run.result?.status ?? "failed",
        reply: run.result?.reply, reason: run.result?.reason)
    } else {
      report(
        run: runID, delegation: nil, status: "unconfirmed", reply: nil,
        reason: "The result could not be retrieved.")
    }
  }
  private func report(
    run: String?, delegation: String?, status: String?, reply: String?, reason: String?
  ) {
    let spoken = bridge.finish(
      run: run, delegation: delegation, status: status, reply: reply, reason: reason)
    flushEvents()
    guard let spoken else { return }
    switch status {
    case "unconfirmed":
      taskStatus =
        "Could not confirm the QM task: \(reason ?? "") Check the conversation before retrying."
    case "pending_approval", "failed", "refused": taskStatus = spoken
    default: taskStatus = reply.flatMap { $0.isEmpty ? nil : $0 } ?? spoken
    }
    transcript.appendResult(taskStatus ?? spoken)
  }
}

private struct VoiceSignal: Decodable {
  let accepted: Bool?
  let replayed: Bool?
  let queuedRunId: String?
}

extension NativeVoiceModel: RTCPeerConnectionDelegate, RTCDataChannelDelegate {
  nonisolated func peerConnection(
    _ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState
  ) {}
  nonisolated func peerConnection(
    _ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream
  ) {}
  nonisolated func peerConnection(
    _ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream
  ) {}
  nonisolated func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
  nonisolated func peerConnection(
    _ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState
  ) {
    if newState == .failed {
      Task { @MainActor [weak self] in
        if self?.peer === peerConnection {
          self?.fail("Voice connection lost. QM tasks already started remain in your history.")
        }
      }
    }
  }
  nonisolated func peerConnection(
    _ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState
  ) {}
  nonisolated func peerConnection(
    _ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate
  ) {}
  nonisolated func peerConnection(
    _ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]
  ) {}
  nonisolated func peerConnection(
    _ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel
  ) {}
  nonisolated func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
    if dataChannel.readyState == .closed {
      Task { @MainActor [weak self] in
        if self?.channel === dataChannel {
          self?.fail("Voice disconnected. QM tasks already started remain in your history.")
        }
      }
    }
  }
  nonisolated func dataChannel(
    _ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer
  ) {
    let data = buffer.data
    Task { @MainActor [weak self] in if self?.channel === dataChannel { self?.receive(data) } }
  }
}

struct VoiceView: View {
  @State private var model: NativeVoiceModel
  private let endsOnDisappear: Bool
  @State private var confirmingAgentVoice = false
  @State private var followsLatest = true
  @State private var transcriptPosition = ScrollPosition(edge: .bottom)
  @State private var workDisclosure = NativeWorkDisclosureState()
  @Environment(\.shellNavHeight) private var navHeight
  init(client: APIClient, conversation: Conversation? = nil) {
    self.init(model: NativeVoiceModel(client: client, conversation: conversation))
  }
  init(model: NativeVoiceModel, endsOnDisappear: Bool = true) {
    _model = State(initialValue: model)
    self.endsOnDisappear = endsOnDisappear
  }
  var body: some View {
    VStack(spacing: 0) {
      if model.transcript.items.isEmpty {
        VStack(spacing: 18) {
          NativeVoiceMark(active: model.connected && !model.muted, connecting: model.connecting)
          Text(heroTitle)
            .font(.custom("IowanOldStyle-Roman", size: 28, relativeTo: .title))
            .foregroundStyle(QMTheme.ink)
            .multilineTextAlignment(.center)
            .contentTransition(.opacity)
          if let permission = model.permissionError {
            NativeAudioPermissionNotice(message: model.status, permission: permission)
              .padding(.horizontal, 24)
          } else if !model.status.isEmpty {
            Text(model.status).font(.subheadline).foregroundStyle(.secondary)
              .multilineTextAlignment(.center).padding(.horizontal, 40)
              .accessibilityAddTraits(.updatesFrequently)
              .contentTransition(.opacity)
          }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .animation(.smooth(duration: 0.35), value: heroTitle)
        .animation(.smooth(duration: 0.35), value: model.status)
      } else {
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 20) {
            ForEach(model.transcript.sections) { section in
              Group {
                if section.isActivity {
                  NativeTimelineActivityGroup(
                    section: section, client: model.client, user: "", disclosure: workDisclosure)
                } else if let item = section.items.first,
                  case .message(let message) = item.content
                {
                  NativeChatMessageView(
                    message: message, client: model.client, showSpeaker: false, user: "")
                }
              }
              .transition(.opacity.combined(with: .move(edge: .bottom)))
            }
          }
          .padding(24).frame(maxWidth: QMTheme.conversationWidth, alignment: .leading)
          .animation(.smooth(duration: 0.3), value: model.transcript.items.count)
        }
        .scrollPosition($transcriptPosition)
        .onScrollPhaseChange { previous, phase, context in
          if phase == .interacting { followsLatest = false }
          if phase == .idle, previous == .interacting || previous == .decelerating {
            followsLatest =
              context.geometry.contentSize.height - context.geometry.visibleRect.maxY <= 44
          }
        }
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .defaultScrollAnchor(followsLatest ? .bottom : nil, for: .sizeChanges)
        .defaultScrollAnchor(.top, for: .alignment)
        .mask(
          LinearGradient(
            stops: [
              .init(color: .clear, location: 0), .init(color: .black, location: 0.06),
              .init(color: .black, location: 0.92), .init(color: .clear, location: 1),
            ],
            startPoint: .top, endPoint: .bottom))
        if !model.status.isEmpty {
          Text(model.status).font(.footnote).foregroundStyle(.secondary)
            .padding(.top, 4).contentTransition(.opacity)
            .animation(.smooth, value: model.status)
        }
      }
      controls.padding(.top, 20)
      Text("Audio goes to OpenAI while connected. Tasks stay in QM.").font(.caption2)
        .foregroundStyle(.tertiary).multilineTextAlignment(.center).padding(.horizontal, 28)
        .padding(.top, 14).padding(.bottom, 8)
    }
    // Pad for the floating nav here: a safe-area inset on the hosting NavigationStack (the
    // Talk to QM tab, Workspace, or a conversation) doesn't reach this view.
    .padding(.bottom, navHeight)
    .onChange(of: model.transcript.items.isEmpty) { _, empty in
      if empty { followsLatest = true }
    }
    .sensoryFeedback(.impact(weight: .medium), trigger: model.connected)
    .sensoryFeedback(.selection, trigger: model.muted)
    .background(QMTheme.paper).navigationBarTitleDisplayMode(.inline)
    .alert(
      "Talk to this agent directly?", isPresented: $confirmingAgentVoice
    ) {
      Button("Start voice", action: startVoice)
      Button("Cancel", role: .cancel) {}
    } message: {
      if let conversation = model.conversation {
        Text(
          "You’ll be speaking directly to \(NativeAgentBranch.name(conversation)), a delegated agent. Spoken requests may change the work it reports to its parent conversation."
        )
      }
    }
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) { voiceMenu }
    }
    .task { if endsOnDisappear { await model.load() } }
    .onDisappear { if endsOnDisappear { model.finish() } }
  }

  private var voiceMenu: some View {
    Menu {
      if !model.voices.isEmpty {
        Picker(
          "Voice",
          selection: Binding(
            get: { model.voice },
            set: { id in Task { await model.chooseVoice(id) } })
        ) {
          ForEach(model.voices) { option in
            VStack {
              Text(option.name)
              Text(option.description)
            }
            .tag(option.id)
          }
        }
        .pickerStyle(.inline)
      }
      if model.conversation == nil {
        Button("New voice conversation", systemImage: "square.and.pencil") { model.startOver() }
          .disabled(!model.canStartOver)
      }
    } label: {
      Label("Voice options", systemImage: "person.wave.2")
    }
    .disabled(model.voices.isEmpty && model.conversation != nil)
  }

  private var heroTitle: String {
    if model.connecting { return "Connecting…" }
    if model.connected { return model.muted ? "Muted" : "Listening" }
    return "Let’s talk"
  }

  @ViewBuilder private var controls: some View {
    let live = model.connected || model.connecting || model.stopping
    HStack(spacing: 28) {
      if live {
        VoiceCircleButton(
          label: model.muted ? "Unmute" : "Mute", icon: model.muted ? "mic.slash.fill" : "mic.fill",
          size: 60, tint: model.muted ? QMTheme.ink : nil
        ) { model.toggleMute() }
        .disabled(!model.connected || model.stopping)
        .transition(.scale.combined(with: .opacity))
        VoiceCircleButton(label: "End voice", icon: "xmark", size: 60, tint: QMTheme.ink) {
          model.finish()
        }
        .disabled(model.stopping)
        .transition(.scale.combined(with: .opacity))
      } else {
        VoiceCircleButton(label: "Start voice", icon: "waveform", size: 76, tint: QMTheme.unread) {
          if model.conversation?.parentSessionId?.isEmpty == false {
            confirmingAgentVoice = true
          } else {
            startVoice()
          }
        }
        .disabled(!model.available)
        .transition(.scale.combined(with: .opacity))
      }
    }
    .frame(height: 80)
    .animation(.spring(duration: 0.4, bounce: 0.25), value: live)
  }

  private func startVoice() {
    Task { await model.start() }
  }
}

/// A round voice control: glass when untinted, a solid disc when tinted.
private struct VoiceCircleButton: View {
  let label: String
  let icon: String
  let size: CGFloat
  var tint: Color?
  let action: () -> Void
  @Environment(\.isEnabled) private var enabled

  var body: some View {
    Button(action: action) {
      disc(
        Image(systemName: icon)
          .font(.system(size: size * 0.36, weight: .semibold))
          .contentTransition(.symbolEffect(.replace))
          .frame(width: size, height: size)
      )
      .opacity(enabled ? 1 : 0.45)
    }
    .buttonStyle(NavPressStyle())
    .accessibilityLabel(label)
  }

  // A square capsule is a circle, so the untinted control reuses the nav's glass.
  @ViewBuilder private func disc(_ icon: some View) -> some View {
    if let tint {
      icon.foregroundStyle(QMTheme.paper)
        .background(Circle().fill(tint).shadow(color: tint.opacity(0.25), radius: 12, y: 4))
    } else {
      icon.modifier(GlassPill())
    }
  }
}

/// Five soft bars: still when idle, breathing while connecting, dancing while listening.
private struct NativeVoiceMark: View {
  let active: Bool
  let connecting: Bool

  var body: some View {
    TimelineView(.animation(paused: !(active || connecting))) { timeline in
      let t = timeline.date.timeIntervalSinceReferenceDate
      HStack(spacing: 6) {
        ForEach(0..<5, id: \.self) { i in
          Capsule().fill(QMTheme.unread)
            .frame(width: 7, height: height(i, t))
        }
      }
      .frame(height: 56)
    }
    .accessibilityHidden(true)
  }

  private func height(_ i: Int, _ t: Double) -> CGFloat {
    let rest: [CGFloat] = [14, 24, 34, 24, 14]
    if active {
      let wave = (sin(t * 5.2 + Double(i) * 1.1) + sin(t * 3.1 + Double(i) * 0.7)) / 2
      return rest[i] + CGFloat(wave) * 12 + 6
    }
    if connecting {
      return rest[i] * CGFloat(0.75 + 0.25 * sin(t * 3 - Double(i) * 0.6))
    }
    return rest[i]
  }
}
