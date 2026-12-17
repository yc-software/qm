import AVFAudio
import SwiftUI

struct ChatView: View {
  @State var model: ChatModel
  var initialSequence: Int? = nil
  var jump: RequestedConversation? = nil
  @State var target: TranscriptTarget?
  @State var pinsExpanded = false
  @State var dictation: NativeDictationModel
  @State var suggestions: NativeSuggestedActivitiesModel
  @State var inheritedExpanded = false
  @State var heading: String?
  @Environment(\.scenePhase) var phase
  @Environment(\.accessibilityReduceMotion) var reduceMotion
  @Environment(\.qmIdentity) var identity
  @Environment(AppModel.self) var app: AppModel?
  @State var showingRuntime = false
  @State var showingAgents = false
  @State var openedConversation: Conversation?
  @State var links = ConversationLinks()
  @State var startingSideChat = false
  @State var followsLatest = true
  @State var transcriptLaidOut = false
  @State var visibleHeight: CGFloat = .infinity
  @State var readerScrolling = false
  // The bottom bar's height with the dictation panel closed, and how far the open panel
  // rises above it. While dictating, the transcript's inset stays at the closed height and
  // the transcript is lifted instead, so it moves on the panel's own spring.
  @State var restingBarHeight: CGFloat = 0
  @State var dictationLift: CGFloat = 0
  // The last open panel's lift, so the next open can start moving the text on the tap
  // instead of a layout pass later. The first open uses a typical panel height.
  @State var expectedDictationLift: CGFloat = 120
  @State var liftsTranscript = false
  @State var retryingHistory = false
  @State var forkingMessageID: String?
  @State var showingWorkers = false
  @State var work: WorkStripsModel?
  @State var composerFocused = false
  @State var awayFromLatest = false
  @State var linkedMessageID: String?
  @Environment(\.shellNavRoom) var navRoom

  init(
    model: ChatModel, initialSequence: Int? = nil, jump: RequestedConversation? = nil
  ) {
    self.jump = jump
    _model = State(initialValue: model)
    _dictation = State(
      initialValue: NativeDictationModel(
        provider: WorkspaceSpeechToTextProvider(client: model.client)))
    _suggestions = State(initialValue: NativeSuggestedActivitiesModel(client: model.client))
    self.initialSequence = initialSequence
    _target = State(
      initialValue: initialSequence.map { TranscriptTarget(sequence: $0, linked: true) })
    _followsLatest = State(initialValue: initialSequence == nil)
    _inheritedExpanded = State(initialValue: initialSequence != nil)
  }

  var liftMotion: Animation {
    dictation.busy ? .smooth(duration: 0.26) : .smooth(duration: 0.5)
  }

  func transcriptScroll(width: CGFloat, proxy: ScrollViewProxy) -> some View {
    ScrollView {
      transcript
        .frame(width: min(width, QMTheme.conversationWidth), alignment: .leading)
        .frame(maxWidth: .infinity)
    }
    .scrollDismissesKeyboard(.interactively)
    .onScrollGeometryChange(for: TranscriptGeometry.self) { geometry in
      TranscriptGeometry(
        contentHeight: geometry.contentSize.height, viewportHeight: geometry.containerSize.height,
        distance: geometry.contentSize.height + geometry.contentInsets.bottom
          - geometry.visibleRect.maxY)
    } action: { previous, current in
      transcriptLaidOut = current.viewportHeight > 0
      guard transcriptLaidOut else { return }
      if followsLatest, !readerScrolling, !current.nearLatest,
        current.sizeChanged(since: previous)
      {
        proxy.scrollTo("transcript", anchor: .bottom)
      } else {
        followsLatest = current.nearLatest
      }
      awayFromLatest = !followsLatest && current.away
    }
    .onScrollGeometryChange(for: CGFloat.self) { geometry in
      geometry.containerSize.height - geometry.contentInsets.top - geometry.contentInsets.bottom
    } action: { _, height in
      visibleHeight = height
    }
    .onScrollPhaseChange { _, phase in
      readerScrolling = [.tracking, .interacting, .decelerating].contains(phase)
    }
    .defaultScrollAnchor(initialSequence == nil ? .bottom : .top, for: .initialOffset)
    .defaultScrollAnchor(followsLatest ? .bottom : nil, for: .sizeChanges)
    .defaultScrollAnchor(.top, for: .alignment)
    .overlay(alignment: .bottom) {
      jumpToLatest(proxy).frame(maxWidth: QMTheme.conversationWidth, alignment: .trailing)
    }
    .onChange(of: inheritedExpanded) { _, expanded in
      if expanded { proxy.scrollTo("fork-origin", anchor: .top) }
    }
    .onChange(of: composerFocused) { _, focused in
      if focused {
        showingAgents = false
      }
    }
    .task(id: model.transcriptEntries.count) { await position(proxy) }
    .onChange(of: transcriptLaidOut) { _, laidOut in
      if laidOut { Task { await position(proxy) } }
    }
    .onChange(of: target) { _, next in
      if next != nil { Task { await position(proxy) } }
    }
    .onChange(of: model.readingSequence) { _, reading in
      guard let reading else { return }
      model.readingSequence = nil
      if target == nil, !followsLatest { target = TranscriptTarget(sequence: reading) }
    }
  }

  func position(_ proxy: ScrollViewProxy) async {
    guard transcriptLaidOut, let target, !model.transcriptEntries.isEmpty else { return }
    if model.needsEarlierHistory(for: target.sequence) {
      await model.loadEarlier()
      return
    }
    let messages = model.messages
    let landed =
      messages.last {
        ($0.sequence ?? Int.max) <= target.sequence
      } ?? messages.first
    if let landed {
      proxy.scrollTo(landed.id, anchor: .top)
      if target.linked { linkedMessageID = landed.id }
      self.target = nil
    }
  }

  var navigationTitleText: String {
    model.conversation.localOnly == true ? "" : model.conversation.label
  }

  var body: some View {
    ScrollViewReader { proxy in
      GeometryReader { geometry in
        ZStack {
          // A fresh scroll view for arriving history takes its bottom anchor as its initial
          // offset, instead of scrolling down after laying out from the top.
          transcriptScroll(width: geometry.size.width, proxy: proxy)
            .transition(
              .asymmetric(insertion: .opacity.combined(with: .offset(y: 16)), removal: .opacity)
            )
            .id(model.hasLoadedTranscript)
        }
        .animation(reduceMotion ? nil : .smooth(duration: 0.45), value: model.hasLoadedTranscript)
        // Changing the inset re-anchors the transcript in one step while the panel springs
        // open, which clipped the last message for a beat. Lifting it is drawn, not laid
        // out, so it tracks the panel frame for frame.
        .offset(y: liftsTranscript ? -dictationLift : 0)
        .animation(reduceMotion ? nil : liftMotion, value: dictationLift)
        .safeAreaInset(edge: .bottom, spacing: 0) {
          bottomBar(proxy, viewport: geometry.size.height)
            .fixedSize(horizontal: false, vertical: dictation.busy)
            .onGeometryChange(for: CGFloat.self) {
              $0.size.height
            } action: { height in
              if dictation.busy {
                dictationLift = max(0, height - restingBarHeight)
                expectedDictationLift = dictationLift
              } else {
                restingBarHeight = height
                dictationLift = 0
              }
            }
            // The open panel overflows upward from the closed bar's height.
            .frame(height: dictation.busy ? restingBarHeight : nil, alignment: .bottom)
        }
      }
    }
    .background(QMTheme.paper)
    .toolbarBackground(QMTheme.paper, for: .navigationBar)
    .toolbarBackground(.visible, for: .navigationBar)
    .environment(\.qmSessionID, model.conversation.id)
    .environment(\.qmConversationLinks, links)
    .navigationDestination(item: $links.opened) { link in
      NativeConversationDestination(
        client: model.client, user: model.user, sessionID: link.id,
        initialSequence: link.sequence)
    }
    .onChange(of: jump) { _, request in links.jump = request?.sequence }
    .onChange(of: links.jump) { _, sequence in
      guard let sequence else { return }
      links.jump = nil
      followsLatest = false
      target = TranscriptTarget(sequence: sequence, linked: true)
    }
    // A blank chat has no title; the greeting says enough.
    .navigationTitle(navigationTitleText)
    .navigationBarTitleDisplayMode(.inline)
    .toolbar { conversationToolbar }
    .navigationDestination(item: $openedConversation) { conversation in
      ChatView(
        model: ChatModel(
          conversation: conversation, client: model.client, user: model.user, knownSession: true))
    }
    .modifier(
      AttachmentDrop(
        enabled: model.conversation.canReply && model.conversation.canAttachFiles
          && model.acceptsAttachments,
        onSelect: model.addAttachments)
    )
    .onChange(of: model.client.generation) { model.cancelAttachmentUpload() }
    .sheet(isPresented: $showingWorkers) {
      if let swarm = work?.swarm {
        NavigationStack { NativeSwarmWorkers(model: swarm, user: model.user) }
      }
    }
    .task(id: model.activeRunID) {
      guard model.conversation.localOnly != true else { return }
      let strips = work ?? WorkStripsModel(client: model.client, sessionID: model.conversation.id)
      work = strips
      await strips.refresh()
    }
    .task {
      guard model.conversation.canReply else { return }
      async let runtime: Void = model.loadRuntime()
      await model.loadMembers()
      await runtime
    }
    .onChange(of: showingAgents) { _, expanded in
      if expanded, dictation.busy {
        showingAgents = false
        return
      }
      if expanded { composerFocused = false }
    }
    .background {
      DrawerOpenWatcher {
        composerFocused = false
        showingAgents = false
        dictation.stop()
      }
    }
    .onChange(of: phase) { _, phase in
      if phase == .background { showingAgents = false }
    }
    .task(id: phase == .active) {
      if phase == .active, model.conversation.canReply { dictation.prepare() }
    }
    .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) {
      notification in
      if notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
        == AVAudioSession.InterruptionType.began.rawValue
      {
        dictation.stop()
      }
    }
    .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.routeChangeNotification)) {
      notification in
      if notification.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt
        == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue,
        dictation.state == .recording
      {
        dictation.stop()
      }
    }
    .onChange(of: model.draft) { _, _ in model.saveDraft() }
    .onChange(of: model.attachments) { _, _ in model.saveDraft() }
    .task(id: phase == .background) {
      if phase != .background { await model.resume() } else { model.pause() }
    }
    .task(id: phase == .background) {
      if phase != .background, model.conversation.canReply || model.conversation.isSubagent {
        await model.queue.poll()
      } else {
        model.queue.stop()
      }
    }
    .onChange(of: model.conversation.localOnly) { app?.adopt(model.conversation) }
    .onDisappear {
      showingAgents = false
      dictation.cancel()
      model.pause()
      model.cancelAttachmentUpload()
      model.queue.stop()
      app?.left(model.conversation.threadRef)
    }
  }

  @ToolbarContentBuilder
  var conversationToolbar: some ToolbarContent {
    ToolbarItem(placement: .principal) {
      NativeConversationTitle(conversation: model.conversation, title: navigationTitleText)
    }
    ToolbarItem(placement: .topBarTrailing) {
      Menu {
        if model.conversation.localOnly != true {
          Button("Subagents", systemImage: "point.3.connected.trianglepath.dotted") {
            composerFocused = false
            showingAgents = true
          }
        }
        if model.conversation.canReply {
          Button("Model and effort", systemImage: "slider.horizontal.3") { showingRuntime = true }
        }
        if model.conversation.isSubagent {
          Button("Make top-level conversation", systemImage: "arrow.up.forward.square") {
            Task { await model.detach() }
          }
          .disabled(model.detaching)
        }
        if !model.conversation.isSubagent {
          NavigationLink {
            NativeConversationTools(model: model)
          } label: {
            Label("All conversation tools", systemImage: "rectangle.3.group")
          }
          .disabled(model.conversation.localOnly == true)
        } else {
          NavigationLink("Activity log") { NativeActivityView(model: model) }
        }
      } label: {
        Image(systemName: "ellipsis.circle")
      }
      .accessibilityLabel("Conversation controls")
    }
    if composerFocused {
      ToolbarItem(placement: .topBarTrailing) {
        Button {
          composerFocused = false
        } label: {
          Image(systemName: "keyboard.chevron.compact.down")
        }
        .accessibilityLabel("Dismiss keyboard")
      }
    }
  }

  func jumpToLatest(_ proxy: ScrollViewProxy) -> some View {
    ZStack {
      if awayFromLatest {
        NativeJumpToLatest(model: model) {
          target = nil
          proxy.scrollTo("transcript", anchor: .bottom)
        }
        .transition(.rise)
      }
    }
    .animation(reduceMotion ? nil : QMMotion.jump, value: awayFromLatest)
  }

  @ViewBuilder
  var pinsSection: some View {
    if !model.pins.isEmpty {
      NativeDisclosureRow(expanded: pinsExpanded) {
        pinsExpanded.toggle()
      } label: {
        Label("Pinned (\(model.pins.count))", systemImage: "pin")
          .font(.subheadline).foregroundStyle(.secondary)
      }
      if pinsExpanded {
        ForEach(model.pins) { pin in
          VStack(alignment: .leading, spacing: 6) {
            MessageMarkdown(text: pin.text ?? pin.preview ?? "Pinned message", client: model.client)
            if pin.text != nil, let preview = pin.preview {
              Text(preview).font(.caption).foregroundStyle(.secondary)
            }
            if let sequence = pin.entrySeq {
              Button("Go to message") {
                followsLatest = false
                target = TranscriptTarget(sequence: sequence, linked: true)
              }
            }
          }.padding(.vertical, 6)
        }
      }
    }
  }

  @ViewBuilder
  var forkOrigin: some View {
    if let origin = model.conversation.forkedFrom, model.conversation.forkBoundarySeq != nil {
      VStack(alignment: .leading, spacing: 12) {
        NavigationLink {
          NativeConversationDestination(
            client: model.client, user: model.user, sessionID: origin.sessionId)
        } label: {
          Label("Forked from \(origin.label)", systemImage: "arrow.triangle.branch")
            .font(.subheadline).multilineTextAlignment(.leading)
        }
        Button {
          inheritedExpanded.toggle()
          if inheritedExpanded {
            Task { await model.loadInheritedHistory() }
          }
        } label: {
          HStack {
            NativeActionLabel(
              title: inheritedExpanded ? "Hide earlier history" : "Show earlier history",
              busyTitle: "Loading earlier history…", busy: model.loadingInherited)
            Spacer()
            if !model.loadingInherited {
              Image(systemName: inheritedExpanded ? "chevron.up" : "chevron.down")
            }
          }.font(.footnote)
        }.disabled(model.loadingInherited)
      }
      .padding(14)
      .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 14))
      .id("fork-origin")
    }
  }

  @State var workDisclosure = NativeWorkDisclosureState()

  func fork(from messageID: String) async {
    guard !model.forking else { return }
    forkingMessageID = messageID
    defer { forkingMessageID = nil }
    openedConversation = await model.fork(from: messageID)
  }

  func askAbout(_ message: ChatMessage) async {
    guard !startingSideChat else { return }
    startingSideChat = true
    defer { startingSideChat = false }
    do {
      openedConversation = try await NativeSideChat.start(
        client: model.client, sessionID: model.conversation.id, about: message)
    } catch { model.error = error.localizedDescription }
  }

  func retryHistory() async {
    guard !retryingHistory else { return }
    retryingHistory = true
    defer { retryingHistory = false }
    await model.resume()
  }

  var showsInitialHistoryPlaceholder: Bool {
    !model.hasLoadedTranscript && (model.error == nil || retryingHistory)
      && model.activeRunID == nil
      && model.transcriptEntries.isEmpty && model.messages.isEmpty
      && model.displayedPartial.isEmpty && model.pending == nil && !model.sending
  }

  var transcript: some View {
    let messages = model.messages
    let forkable = model.forkableMessageIDs
    let timeline = model.timeline.items
    let inherited = timeline.filter { $0.isInherited(in: model.conversation) }
    let current = timeline.filter { !$0.isInherited(in: model.conversation) }
    let visible = inheritedExpanded ? inherited + current : current
    let sections = NativeChatTranscriptSection.grouped(
      visible, activeRunID: model.activeRunID, status: model.workStatus)
    let slack =
      model.conversation.surface == "slack" ? NativeSlackThreadLayout(messages) : nil
    let othersTyped = messages.contains {
      $0.role == "user" && $0.speakerID != nil
        && !MessageSpeakers.same($0.speakerID, identity?.user)
    }
    let showSpeakers =
      model.conversation.isShared || othersTyped
      || Set(messages.filter { $0.role == "user" }.compactMap(\.speaker)).count > 1
    let prompt = sections.lastIndex { $0.isPrompt }
    let divides = { (section: NativeChatTranscriptSection) in
      inheritedExpanded && !inherited.isEmpty && section.items.first?.id == current.first?.id
    }
    let row = { (section: NativeChatTranscriptSection, pin: NativePromptPin?) in
      sectionRow(
        section, showSpeakers: showSpeakers, forkable: forkable, slack: slack, pin: pin)
    }
    return LazyVStack(alignment: .leading, spacing: 16, pinnedViews: [.sectionHeaders]) {
      Group {
        pinsSection
        forkOrigin
        if model.earlierItems > 0,
          inheritedExpanded || model.conversation.forkBoundarySeq == nil
            || model.earlierItems > (model.conversation.forkBoundarySeq ?? -1) + 1
        {
          Button {
            Task { await model.loadEarlier() }
          } label: {
            NativeActionLabel(
              title: "Show earlier messages",
              busyTitle: target != nil
                ? "Loading selected message…" : "Loading earlier messages…",
              busy: model.loadingEarlier)
          }.disabled(model.loadingEarlier)
        }
        if showsInitialHistoryPlaceholder {
          NativeChatHistoryPlaceholder()
        } else if model.hasLoadedTranscript && model.transcriptEntries.isEmpty
          && model.earlierItems == 0 && visible.isEmpty && model.displayedPartial.isEmpty
          && model.activeRunID == nil && model.pending == nil && model.workStatus == nil
        {
          VStack(spacing: 20) {
            if model.conversation.canReply {
              Text(heading ?? "")
                .font(.custom("IowanOldStyle-Roman", size: 28, relativeTo: .title))
                .foregroundStyle(QMTheme.ink)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
                .onAppear { heading = heading ?? NativeChatHeading.next() }
            } else {
              Text("No readable messages in this conversation.")
                .font(.footnote).foregroundStyle(.secondary)
            }
            if model.draft.isEmpty, model.attachments.isEmpty, model.conversation.localOnly == true,
              ScopeKind(scopeId: model.conversation.scopeId) == .personal, let identity
            {
              NativeSuggestedActivities(model: suggestions, identity: identity) { activity in
                guard model.draft.isEmpty else { return }
                model.draft = activity.prompt
                model.saveDraft()
                composerFocused = true
              }
            }
          }
          .containerRelativeFrame(.vertical, alignment: .center) { height, _ in height * 0.85 }
          .animation(reduceMotion ? nil : .smooth(duration: 0.3), value: composerFocused)
        }
        ForEach(sections[..<(prompt ?? sections.endIndex)]) { section in
          if divides(section) { conversationDivider }
          row(section, nil)
        }
        if let prompt {
          if divides(sections[prompt]) { conversationDivider }
          NativePinnedPrompt(spacing: 16, visibleHeight: visibleHeight) { pin in
            row(sections[prompt], pin)
          } reply: {
            ForEach(sections[(prompt + 1)...]) { section in
              if divides(section) { conversationDivider }
              row(section, nil)
            }
            streamingReply
          }
        } else {
          streamingReply
        }
      }
      .padding(.horizontal, 16)
    }
    .padding(.vertical, 20)
    .frame(maxWidth: .infinity, alignment: .leading)
    .id("transcript")
  }

  var conversationDivider: some View {
    HStack {
      Rectangle().frame(height: 1)
      Text("This conversation").font(.caption).fixedSize()
      Rectangle().frame(height: 1)
    }.foregroundStyle(.secondary)
  }

  @ViewBuilder var streamingReply: some View {
    if model.liveTimeline == nil, !model.displayedPartial.isEmpty {
      VStack(alignment: .leading, spacing: 8) {
        MessageMarkdown(text: model.displayedPartial, client: model.client, streaming: true)
      }.accessibilityIdentifier("streamingResponse")
    }
  }

  func sectionRow(
    _ section: NativeChatTranscriptSection, showSpeakers: Bool, forkable: Set<String>,
    slack: NativeSlackThreadLayout?, pin: NativePromptPin?
  ) -> some View {
    VStack(alignment: .leading, spacing: 16) {
      if section.isActivity {
        NativeTimelineActivityGroup(
          section: section, client: model.client, user: model.user,
          disclosure: workDisclosure,
          reasoningText: model.reasoningText,
          startedAt: section.runID == model.activeRunID ? model.activeRunStartedAt : nil,
          onShowAgents: {
            composerFocused = false
            showingAgents = true
          },
          onInspect: { followsLatest = false })
      } else if let item = section.items.first {
        timelineRow(
          item, showSpeakers: showSpeakers, forkable: forkable, slack: slack, pin: pin)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .overlay {
      if section.id == linkedMessageID {
        NativeLinkedFlash { if linkedMessageID == section.id { linkedMessageID = nil } }
      }
    }
    .id(section.id)
  }

  func displayed(_ message: ChatMessage, streaming: Bool) -> ChatMessage {
    guard streaming else { return message }
    var message = message
    message.text = model.displayedPartial
    return message
  }

  @ViewBuilder func timelineRow(
    _ item: NativeChatTimelineItem, showSpeakers: Bool, forkable: Set<String>,
    slack: NativeSlackThreadLayout?, pin: NativePromptPin?
  ) -> some View {
    switch item.content {
    case .message(let message):
      NativeChatMessageView(
        message: displayed(message, streaming: item.streaming), client: model.client,
        showSpeaker: showSpeakers, user: model.user,
        conversationID: model.conversation.id,
        onFork: !model.conversation.isSubagent && forkable.contains(message.id) && !model.forking
          ? { Task { await fork(from: message.id) } } : nil,
        onAskAbout: !model.conversation.isSubagent && model.conversation.localOnly != true
          ? { message in Task { await askAbout(message) } } : nil,
        forking: forkingMessageID == message.id, streaming: item.streaming,
        slack: slack.flatMap { slack in
          NativeSlackThreadLayout.shows(message)
            ? NativeSlackRowStyle(
              continued: slack.continued.contains(message.id),
              appIconURL: identity?.slackAppIconUrl.flatMap(URL.init(string:)))
            : nil
        },
        pin: pin
      )
      .accessibilityIdentifier(item.streaming ? "streamingResponse" : "message-\(item.id)")
    case .work, .reasoning:
      EmptyView()
    }
  }

  func bottomBar(_ proxy: ScrollViewProxy, viewport: CGFloat) -> some View {
    ChatComposer(
      model: model, dictation: dictation, viewport: viewport,
      composerFocused: $composerFocused, showingAgents: $showingAgents,
      showingRuntime: $showingRuntime, openedConversation: $openedConversation,
      showingWorkers: $showingWorkers, work: work,
      retryingHistory: retryingHistory, retryHistory: retryHistory,
      toLatest: {
        target = nil
        proxy.scrollTo("transcript", anchor: .bottom)
      },
      liftTranscript: {
        liftsTranscript = followsLatest
        dictationLift = expectedDictationLift
      }
    )
    .padding(.horizontal, 16).padding(.vertical, 12)
    .padding(.bottom, navRoom)
    .frame(maxWidth: QMTheme.conversationWidth)
    .frame(maxWidth: .infinity)
    // Leave the bar's 12pt top padding plus a 16pt overlap clear so, as on web, the
    // transcript runs 16pt behind the composer's top edge before the bar turns opaque.
    .background(
      QMTheme.paper.padding(.top, 12 + 16).ignoresSafeArea(.container, edges: .bottom)
    )
    .coordinateSpace(.conversationBar)
  }

}

extension View {
  func composerChrome() -> some View {
    background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 24))
      .shadow(color: .black.opacity(0.08), radius: 12, y: 3)
      .overlay {
        RoundedRectangle(cornerRadius: 24).strokeBorder(QMTheme.border, lineWidth: 1)
      }
  }

  func composerStripChrome() -> some View {
    background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 16))
      .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(QMTheme.border, lineWidth: 1) }
  }
}

struct ComposerSendLabel: View {
  let enabled: Bool
  var sending = false
  var symbol = "arrow.up"

  var body: some View {
    Group {
      if sending {
        NativeWave()
          .transition(.opacity.combined(with: .scale(scale: 0.8)))
      } else {
        Image(systemName: symbol).font(.system(size: 14, weight: .bold))
          .transition(.opacity.combined(with: .scale(scale: 0.8)))
      }
    }
    .foregroundStyle(QMTheme.onCTA)
    .composerCircle(QMTheme.cta.opacity(enabled ? 1 : 0.35))
  }
}

extension View {
  /// The composer's round buttons: a 32pt circle inside a full 44pt tap target.
  func composerCircle(_ fill: Color, border: Color = .clear) -> some View {
    frame(width: 32, height: 32)
      .background(fill, in: Circle())
      .overlay(Circle().strokeBorder(border))
      .frame(width: 44, height: 44)
      .contentShape(Rectangle())
  }
}

// Reads the drawer state on its own, so opening the drawer doesn't re-render the transcript.
private struct DrawerOpenWatcher: View {
  @Environment(\.conversationDrawerOpen) var open
  let onOpen: () -> Void

  var body: some View {
    Color.clear.onChange(of: open) { _, open in
      if open { onOpen() }
    }
  }
}
