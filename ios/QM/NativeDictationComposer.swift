import SwiftUI

struct NativeDictationComposer: View {
  let model: NativeDictationModel
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @Environment(\.verticalSizeClass) private var verticalSizeClass
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var appeared = false

  var body: some View {
    VStack(spacing: 8) {
      NativeDictationWaveform(model: model)
        .frame(
          height: verticalSizeClass == .compact || dynamicTypeSize.isAccessibilitySize ? 36 : 48
        )
        .padding(.horizontal, 2)
        .padding(.top, 6)
        .padding(.bottom, 8)
        .scaleEffect(x: 1, y: appeared || reduceMotion ? 1 : 0.1)
        .opacity(appeared || reduceMotion ? 1 : 0)
        .animation(
          reduceMotion ? nil : .spring(duration: 0.5, bounce: 0.28).delay(0.04), value: appeared
        )
        .overlay {
          if !status.isEmpty {
            Text(status)
              .font(.callout)
              .foregroundStyle(QMTheme.ink.opacity(0.7))
              .padding(.horizontal, 10)
              .padding(.vertical, 4)
              .background(QMTheme.surface.opacity(0.92), in: Capsule())
              .transition(.opacity)
          }
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: status)
        .contentShape(Rectangle())
        .onTapGesture { if model.canFinish { model.finish() } }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(status.isEmpty ? spokenStatus : status)
        .accessibilityHint(
          model.canFinish ? "Stops recording and puts the text in the message field" : ""
        )
        .accessibilityAddTraits(model.canFinish ? .isButton : [])

      if let error = model.error {
        NativeAudioPermissionNotice(message: error, permission: model.permissionError)
      }
    }
    // The ✕ and ↑ live in the composer's own button row (ChatView), so they never move.
    .padding(.horizontal, 4)
    .padding(.top, 8)
    .accessibilityIdentifier("dictationComposer")
    .onAppear { appeared = true }
    // A light tap when the microphone goes live, a firmer one when recording ends,
    // and a warning when audio is saved for retry.
    .sensoryFeedback(trigger: model.state) { old, new in
      if old == .preparing, new == .recording { return .impact(weight: .light, intensity: 0.9) }
      if old == .recording, new == .transcribing || new == .ready {
        return .impact(flexibility: .rigid, intensity: 0.55)
      }
      return new == .retry ? .warning : nil
    }
    .sensoryFeedback(trigger: model.hold) { _, hold in
      if hold == .send { return .impact(weight: .medium, intensity: 0.8) }
      return hold == .cancel ? .impact(flexibility: .soft, intensity: 0.6) : nil
    }
  }

  private var status: String {
    switch model.hold {
    case .send: return "Release to send"
    case .cancel: return "Release to cancel"
    case nil: break
    }
    switch model.state {
    case .idle, .preparing, .recording: return ""
    case .ready: return "Recording stopped"
    case .transcribing: return "Transcribing…"
    case .retry: return model.retryRecordsAgain ? "Nothing was heard" : "Recording saved for retry"
    }
  }

  private var spokenStatus: String {
    model.state == .preparing ? "Preparing microphone…" : "Listening…"
  }
}

struct NativeDictationMicButton: View {
  let model: NativeDictationModel
  @Binding var pressed: Bool
  let begin: () -> Void
  @State private var pressedAt: Date?
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private static let holdDelay = 0.3
  private static let cancelDistance = 80.0

  var body: some View {
    Image(systemName: model.hold == nil ? "mic" : "mic.fill")
      .font(.system(size: 18))
      .frame(width: 44, height: 44)
      .foregroundStyle(model.hold == .cancel ? QMTheme.ink.opacity(0.4) : QMTheme.ink)
      .scaleEffect(model.hold == .send ? 1.3 : 1)
      .animation(reduceMotion ? nil : .spring(duration: 0.25, bounce: 0.3), value: model.hold)
      .contentShape(Rectangle())
      .gesture(
        DragGesture(minimumDistance: 0)
          .onChanged { value in
            guard let pressedAt else { return press() }
            guard model.hold != nil || Date.now.timeIntervalSince(pressedAt) >= Self.holdDelay
            else { return }
            model.hold = Self.cancels(value.translation) ? .cancel : .send
          }
          .onEnded { value in
            let held = pressedAt.map { Date.now.timeIntervalSince($0) >= Self.holdDelay } ?? false
            pressedAt = nil
            pressed = false
            model.hold = nil
            guard held else { return }
            if Self.cancels(value.translation) {
              model.cancel()
            } else {
              model.finish(sending: true)
            }
          }
      )
      .accessibilityElement()
      .accessibilityLabel("Dictate message")
      .accessibilityHint("Touch and hold to dictate, then release to send")
      .accessibilityAddTraits(.isButton)
      .accessibilityAction { begin() }
  }

  private func press() {
    let now = Date.now
    pressedAt = now
    pressed = true
    begin()
    Task {
      try? await Task.sleep(for: .seconds(Self.holdDelay))
      if pressedAt == now, model.hold == nil, model.busy { model.hold = .send }
    }
  }

  private static func cancels(_ translation: CGSize) -> Bool {
    hypot(translation.width, translation.height) > cancelDistance
  }
}

/// The dictation panel's discard button, shown in the composer row where the plus sits.
struct NativeDictationDiscardButton: View {
  let model: NativeDictationModel

  var body: some View {
    Button {
      model.cancel()
    } label: {
      Image(systemName: "xmark")
        .font(.system(size: 14, weight: .bold))
        .foregroundStyle(QMTheme.ink)
        .composerCircle(QMTheme.ink.opacity(0.08))
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Discard recording")
  }
}

/// The dictation panel's send (or retry) button, shown in the composer row where send sits.
struct NativeDictationSendButton: View {
  let model: NativeDictationModel
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    if model.state == .retry {
      Button {
        model.retry()
      } label: {
        Image(systemName: "arrow.clockwise")
          .font(.system(size: 14, weight: .bold))
          .foregroundStyle(QMTheme.paper)
          .composerCircle(QMTheme.ink)
      }
      .buttonStyle(.plain)
      .accessibilityLabel(model.retryRecordsAgain ? "Record again" : "Retry transcription")
    } else {
      Button {
        model.finish(sending: true)
      } label: {
        ComposerSendLabel(enabled: model.canFinish, sending: model.state == .transcribing)
          .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: model.state)
      }
      .buttonStyle(.plain)
      .disabled(!model.canFinish)
      .accessibilityLabel(model.state == .transcribing ? "Sending dictation" : "Send dictation")
    }
  }
}

private struct NativeDictationWaveform: View {
  let model: NativeDictationModel
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var scroll = NativeWaveformScroll()

  private static let pitch = 4.0
  private static let bar = 2.5
  private static let head = 6.0
  private static let headGap = 2.5
  private static let headRest = 8.0
  private static let fade = 96.0
  private static let coolingBars = 32.0
  private static let sweepSeconds = 1.4
  private static let sweepWidth = 70.0

  var body: some View {
    let state = model.state
    let ink = QMTheme.ink
    let parked = state == .ready || state == .retry
    TimelineView(.animation(minimumInterval: reduceMotion ? 0.1 : nil, paused: parked)) {
      timeline in
      let time = timeline.date.timeIntervalSinceReferenceDate
      Canvas { context, size in
        draw(
          in: &context, width: Double(size.width), height: Double(size.height), time: time,
          state: state, ink: ink)
      }
    }
    .mask {
      HStack(spacing: 0) {
        LinearGradient(colors: [.clear, .black], startPoint: .leading, endPoint: .trailing)
          .frame(width: Self.fade)
        Color.black
      }
    }
    .opacity(parked ? 0.55 : 1)
    .animation(reduceMotion ? nil : .easeOut(duration: 0.3), value: parked)
    .frame(maxWidth: .infinity)
    .accessibilityHidden(true)
  }

  private func draw(
    in context: inout GraphicsContext, width: Double, height: Double, time: Double,
    state: NativeDictationModel.State, ink: Color
  ) {
    let edge = width - Self.head - Self.headGap
    let reading = model.meter.read(last: max(0, Int(edge / Self.pitch)) + 5)
    let first = reading.count - reading.bars.count
    func size(_ index: Int) -> Double {
      index >= first && index < reading.count ? reading.bars[index - first] : 0
    }
    let recording = state == .recording
    let moved = scroll.advance(to: reading.count, at: time)
    let playhead = reduceMotion ? moved.rounded(.down) : moved
    let newest = Int(playhead.rounded(.down))
    let sweeping = state == .transcribing && !reduceMotion
    let turn = time.truncatingRemainder(dividingBy: Self.sweepSeconds) / Self.sweepSeconds
    let sweep = turn * (width + 4 * Self.sweepWidth) - 2 * Self.sweepWidth
    let middle = height / 2
    var history = context
    history.clip(to: Path(CGRect(x: 0, y: 0, width: edge, height: height)))
    var index = newest
    while true {
      let age = playhead - Double(index)
      let x = edge - age * Self.pitch
      guard x + Self.bar > 0 else { break }
      let amount = size(index) * min(1, age)
      let fresh = recording ? max(0, 1 - age / Self.coolingBars) : 0
      let distance = (x - sweep) / Self.sweepWidth
      let shimmer = sweeping ? 0.45 + 0.55 * exp(-distance * distance) : 1
      let opacity = (0.2 + (0.4 + 0.4 * fresh) * min(1, amount * 6)) * shimmer
      let tall = Self.bar + (height - Self.bar) * amount
      let color = ink.mix(with: QMTheme.unread, by: pow(fresh, 1.5))
      history.fill(
        Path(
          roundedRect: CGRect(x: x, y: middle - tall / 2, width: Self.bar, height: tall),
          cornerRadius: Self.bar / 2),
        with: .color(color.opacity(opacity)))
      index -= 1
    }
    guard recording || state == .preparing else { return }
    let live = size(newest - 1) + (size(newest) - size(newest - 1)) * (playhead - Double(newest))
    let breath = reduceMotion ? 0.5 : 0.5 + 0.5 * sin(time * 2 * .pi * 0.8)
    let tall = max(Self.headRest + 2 * breath, Self.head + (height - Self.head) * live)
    context.fill(
      Path(
        roundedRect: CGRect(
          x: width - Self.head, y: middle - tall / 2, width: Self.head, height: tall),
        cornerRadius: Self.head / 2),
      with: .color(QMTheme.unread))
  }
}

final class NativeWaveformScroll {
  private static let lag = 2.5
  private static let resync = 8.0
  private var playhead: Double?
  private var drift = 0.0
  private var last: Double?

  func advance(to count: Int, at time: Double) -> Double {
    let elapsed = last.map { min(max(time - $0, 0), 0.1) } ?? 0
    last = time
    let count = Double(count)
    let target = max(0, count - Self.lag)
    guard let playhead, abs(target - playhead) < Self.resync else {
      playhead = target
      return target
    }
    drift += (target - playhead - drift) * (1 - exp(-elapsed / 0.5))
    let pace = min(1.5, max(0.5, 1 + 0.3 * drift))
    let next = min(count, playhead + elapsed * DictationLevel.barsPerSecond * pace)
    self.playhead = next
    return next
  }
}

/// A gradient that glows inward from the dictation panel's edge while the speaker is talking.
/// It stays hidden in silence and grows brighter and deeper as the voice gets louder.
struct NativeDictationGlow: View {
  let model: NativeDictationModel
  var cornerRadius: CGFloat = 24
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var smoother = NativeWaveSmoother()

  /// One band of colour patches around the rim. Each band turns at its own speed and wobbles,
  /// so the patches drift past one another and the edge never lights evenly.
  private struct Band {
    let colors: [Color]
    let speed: Double
    let phase: Double
  }

  private static let blue = Color(red: 0.20, green: 0.39, blue: 0.88)
  private static let sky = Color(red: 0.43, green: 0.61, blue: 0.97)
  private static let violet = Color(red: 0.55, green: 0.40, blue: 0.98)
  private static let pink = Color(red: 0.98, green: 0.45, blue: 0.62)
  private static let coral = Color(red: 1.00, green: 0.55, blue: 0.47)
  private static let bands = [
    Band(
      colors: [
        blue, blue.opacity(0), sky.opacity(0), sky, violet.opacity(0), blue.opacity(0), blue,
      ],
      speed: 23, phase: 0),
    Band(
      colors: [
        pink.opacity(0), pink, pink.opacity(0), violet.opacity(0), violet, violet.opacity(0),
        pink.opacity(0),
      ],
      speed: -31, phase: 1.7),
    Band(
      colors: [
        coral.opacity(0), sky.opacity(0), coral, coral.opacity(0), blue.opacity(0), blue,
        coral.opacity(0),
      ],
      speed: 17, phase: 3.9),
  ]

  var body: some View {
    let active = model.state == .recording
    TimelineView(.animation(minimumInterval: reduceMotion ? 0.1 : nil, paused: !active)) {
      timeline in
      let time = timeline.date.timeIntervalSinceReferenceDate
      let level = 0.6 * smoother.step(toward: active ? model.level : 0, at: time)
      let shape = RoundedRectangle(cornerRadius: cornerRadius)
      let presence = min(1, level / 0.3)
      ZStack {
        ForEach(Self.bands.indices, id: \.self) { index in
          let band = Self.bands[index]
          let wobble = sin(time * (1.3 + Double(index) * 0.7) + band.phase)
          let flicker = reduceMotion ? 1 : 0.6 + 0.4 * wobble * sin(time * 2.9 + band.phase * 2)
          let drift = time * band.speed + 30 * sin(time * 0.6 + band.phase)
          let angle = band.phase * 57 + (reduceMotion ? 0 : drift)
          shape.strokeBorder(
            AngularGradient(colors: band.colors, center: .center, angle: .degrees(angle)),
            lineWidth: 3 + 6 * level * flicker
          )
          .opacity(0.5 * presence * flicker)
        }
      }
      .blur(radius: 6)
      .drawingGroup()
      .clipShape(shape)
    }
    .opacity(active ? 1 : 0)
    .animation(reduceMotion ? nil : .easeOut(duration: 0.35), value: active)
    .allowsHitTesting(false)
    .accessibilityHidden(true)
  }
}

/// Eases the microphone level, which arrives ten times a second, into per-frame motion:
/// quick to rise with the voice and slower to settle.
private final class NativeWaveSmoother {
  private var value = 0.0
  private var last: Double?

  func step(toward target: Double, at time: Double) -> Double {
    let elapsed = last.map { min(max(time - $0, 0), 0.1) } ?? 0
    last = time
    let rate = target > value ? 14.0 : 5.0
    value += (target - value) * (1 - exp(-rate * elapsed))
    return value
  }
}
