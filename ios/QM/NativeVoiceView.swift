import AVFAudio
import SwiftUI

struct VoiceView: View {
  @State private var model: NativeVoiceModel
  @State private var confirmingAgentVoice = false
  @State private var followsLatest = true
  @State private var transcriptPosition = ScrollPosition(edge: .bottom)
  @State private var workDisclosure = NativeWorkDisclosureState()
  @Environment(\.shellNavHeight) private var navHeight
  init(client: APIClient, conversation: Conversation? = nil) {
    self.init(model: NativeVoiceModel(client: client, conversation: conversation))
  }
  init(model: NativeVoiceModel) {
    _model = State(initialValue: model)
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
    .padding(.bottom, navHeight)
    .onChange(of: model.transcript.items.isEmpty) { _, empty in
      if empty { followsLatest = true }
    }
    .sensoryFeedback(.impact(weight: .medium), trigger: model.connected)
    .sensoryFeedback(.selection, trigger: model.muted)
    .background(QMTheme.paper).navigationBarTitleDisplayMode(.inline)
    .alert(
      "Talk to this subagent directly?", isPresented: $confirmingAgentVoice
    ) {
      Button("Start voice", action: startVoice)
      Button("Cancel", role: .cancel) {}
    } message: {
      if let conversation = model.conversation {
        Text(
          "You’ll be speaking directly to \(NativeAgentBranch.name(conversation)), a delegated subagent. Spoken requests may change the work it reports to its parent conversation."
        )
      }
    }
    .toolbar {
      ToolbarItem(placement: .topBarTrailing) { voiceMenu }
    }
    .task { await model.load() }
    .onDisappear { model.finish() }
    .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) {
      notification in
      if let type = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt {
        model.interruptAudio(
          type, options: notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0)
      }
    }
    .onReceive(
      NotificationCenter.default.publisher(for: UIDevice.proximityStateDidChangeNotification)
    ) {
      _ in model.routeForProximity()
    }
    .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.routeChangeNotification)) {
      notification in
      model.updatePlaybackVolume()
      if notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
        == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue
      {
        model.headphonesDisconnected()
      }
    }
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
        ) { model.setMuted(!model.muted) }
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

  @ViewBuilder private func disc(_ icon: some View) -> some View {
    if let tint {
      icon.foregroundStyle(QMTheme.paper)
        .background(Circle().fill(tint).shadow(color: tint.opacity(0.25), radius: 12, y: 4))
    } else {
      icon.modifier(GlassPill())
    }
  }
}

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
