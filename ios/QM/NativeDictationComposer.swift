import SwiftUI

struct NativeDictationComposer: View {
  let model: NativeDictationModel
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @Environment(\.verticalSizeClass) private var verticalSizeClass
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var appeared = false

  var body: some View {
    VStack(spacing: 8) {
      VStack(spacing: 8) {
        NativeDictationWaveform(model: model)
          .frame(
            height: verticalSizeClass == .compact || dynamicTypeSize.isAccessibilitySize ? 36 : 48
          )
          .padding(.horizontal, 2)
          .padding(.top, 10)
          .padding(.bottom, 4)
          .scaleEffect(x: 1, y: appeared || reduceMotion ? 1 : 0.1)
          .opacity(appeared || reduceMotion ? 1 : 0)
          .animation(
            reduceMotion ? nil : .spring(duration: 0.5, bounce: 0.28).delay(0.04), value: appeared)

        status
          .entrance(appeared, delay: 0.14, reduceMotion: reduceMotion)
      }
      .contentShape(Rectangle())
      .onTapGesture { if model.canFinish { model.finish() } }
      .accessibilityElement(children: .ignore)
      .accessibilityLabel(label)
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
  }

  private var status: some View {
    HStack(spacing: 8) {
      Text(label)
      if let startedAt = model.startedAt {
        Text(
          timerInterval: startedAt...Date.distantFuture, pauseTime: model.stoppedAt,
          countsDown: false, showsHours: false
        )
        .monospacedDigit()
        .opacity(0.7)
      }
    }
    .font(.callout)
    .foregroundStyle(QMTheme.ink.opacity(0.58))
    .frame(maxWidth: .infinity)
  }

  private var label: String {
    switch model.state {
    case .idle: ""
    case .preparing: "Preparing microphone…"
    case .recording: "Listening…"
    case .ready: "Recording stopped"
    case .transcribing: "Transcribing…"
    case .retry: model.retryRecordsAgain ? "Nothing was heard" : "Recording saved for retry"
    }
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

extension View {
  /// Fades and lifts a dictation row in after the panel opens, staggered by `delay`.
  fileprivate func entrance(_ appeared: Bool, delay: Double, reduceMotion: Bool) -> some View {
    opacity(appeared || reduceMotion ? 1 : 0)
      .offset(y: appeared || reduceMotion ? 0 : 6)
      .animation(reduceMotion ? nil : .easeOut(duration: 0.28).delay(delay), value: appeared)
  }
}

private struct NativeDictationWaveform: View {
  let model: NativeDictationModel
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var scroll = NativeWaveformScroll()
  @State private var smoother = NativeWaveSmoother()

  private static let pitch = 4.0
  private static let bar = 2.5
  private static let head = 6.0
  private static let headGap = 6.0
  private static let headRest = 8.0
  private static let fade = 64.0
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
    let reading = model.meter.read()
    let recording = state == .recording
    let moved = scroll.advance(to: reading.count, at: time)
    let playhead = reduceMotion ? moved.rounded(.down) : moved
    let live = smoother.step(toward: recording ? reading.bars.last ?? 0 : 0, at: time)
    let sweeping = state == .transcribing && !reduceMotion
    let turn = time.truncatingRemainder(dividingBy: Self.sweepSeconds) / Self.sweepSeconds
    let sweep = turn * (width + 4 * Self.sweepWidth) - 2 * Self.sweepWidth
    let middle = height / 2
    let edge = width - Self.head - Self.headGap
    let first = reading.count - reading.bars.count
    var history = context
    history.clip(to: Path(CGRect(x: 0, y: 0, width: edge, height: height)))
    var index = Int(playhead.rounded(.down))
    while true {
      let age = playhead - Double(index)
      let x = edge - age * Self.pitch
      guard x + Self.bar > 0 else { break }
      let value = index >= first && index < reading.count ? reading.bars[index - first] : 0
      let amount = value * min(1, age)
      let fresh = recording ? max(0, 1 - age / Self.coolingBars) : 0
      let distance = (x - sweep) / Self.sweepWidth
      let shimmer = sweeping ? 0.45 + 0.55 * exp(-distance * distance) : 1
      let opacity = (0.2 + (0.4 + 0.3 * fresh) * min(1, amount * 6)) * shimmer
      let tall = Self.bar + (height - Self.bar) * amount
      let color = ink.mix(with: QMTheme.unread, by: 0.6 * pow(fresh, 1.5))
      history.fill(
        Path(
          roundedRect: CGRect(x: x, y: middle - tall / 2, width: Self.bar, height: tall),
          cornerRadius: Self.bar / 2),
        with: .color(color.opacity(opacity)))
      index -= 1
    }
    guard recording else { return }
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

private final class NativeWaveformScroll {
  private var playhead = 0.0
  private var last: Double?

  func advance(to count: Int, at time: Double) -> Double {
    let elapsed = last.map { min(max(time - $0, 0), 0.1) } ?? 0
    last = time
    let count = Double(count)
    playhead = min(count, max(playhead + elapsed * DictationLevel.barsPerSecond, count - 3))
    return playhead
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
    TimelineView(.animation(minimumInterval: reduceMotion ? 0.1 : 1.0 / 60, paused: !active)) {
      timeline in
      let time = timeline.date.timeIntervalSinceReferenceDate
      let level = smoother.step(toward: active ? model.level : 0, at: time)
      let shape = RoundedRectangle(cornerRadius: cornerRadius)
      // Room noise sits below the threshold, so nothing shows until the person speaks.
      let presence = min(1, max(0, (level - 0.12) / 0.3))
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
          .blur(radius: 4 + 4 * level)
          .opacity(0.5 * presence * flicker)
        }
      }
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
