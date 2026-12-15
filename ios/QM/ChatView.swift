import AVFAudio
import SwiftUI

struct ChatView: View {
  @State private var model: ChatModel
  var initialSequence: Int? = nil
  var onShowConversations: (() -> Void)? = nil
  @State private var targetSequence: Int?
  @State private var pinsExpanded = false
  @State private var dictation: NativeDictationModel
  @State private var suggestions: NativeSuggestedActivitiesModel
  @State private var inheritedExpanded = false
  @Environment(\.scenePhase) private var phase
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @Environment(\.verticalSizeClass) private var verticalSizeClass
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.qmIdentity) private var identity
  @Environment(AppModel.self) private var app: AppModel?
  @State private var approvalToConfirm: Approval?
  @State private var showingRuntime = false
  @State private var showingAgents = false
  @State private var openedConversation: Conversation?
  @State private var startingSideChat = false
  @State private var followsLatest = true
  @State private var transcriptLaidOut = false
  @State private var readerScrolling = false
  // The bottom bar's height with the dictation panel closed, and how far the open panel
  // rises above it. While dictating, the transcript's inset stays at the closed height and
  // the transcript is lifted instead, so it moves on the panel's own spring.
  @State private var restingBarHeight: CGFloat = 0
  @State private var dictationLift: CGFloat = 0
  // The last open panel's lift, so the next open can start moving the text on the tap
  // instead of a layout pass later. The first open uses a typical panel height.
  @State private var expectedDictationLift: CGFloat = 120
  @State private var liftsTranscript = false
  @State private var previewingAttachment: UploadAttachment?
  @State private var stopping = false
  @State private var retryingHistory = false
  @State private var forkingMessageID: String?
  @State private var approvalSubmission: (id: String, approved: Bool)?
  @State private var showingWorkers = false
  @State private var swarm: SwarmModel?
  @State private var composerFocused = false
  @State private var micPressed = false
  @Environment(\.shellNavRoom) private var navRoom

  init(
    model: ChatModel, initialSequence: Int? = nil, onShowConversations: (() -> Void)? = nil
  ) {
    _model = State(initialValue: model)
    _dictation = State(
      initialValue: NativeDictationModel(
        provider: WorkspaceSpeechToTextProvider(client: model.client)))
    _suggestions = State(initialValue: NativeSuggestedActivitiesModel(client: model.client))
    self.initialSequence = initialSequence
    self.onShowConversations = onShowConversations
    _targetSequence = State(initialValue: initialSequence)
    _followsLatest = State(initialValue: initialSequence == nil)
    _inheritedExpanded = State(initialValue: initialSequence != nil)
  }

  private var hasDraft: Bool {
    !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      || model.composerShowsAttachments
  }

  private var canSend: Bool {
    hasDraft && !dictation.busy && !model.sending && model.queued == nil
      && (!model.uploading || model.canSendBeforeUploadsLand)
      && !model.approvals.contains(where: \.blocksComposer)
  }

  private func transcriptScroll(width: CGFloat, proxy: ScrollViewProxy) -> some View {
    ScrollView {
      transcript
        .frame(width: min(width, QMTheme.conversationWidth), alignment: .leading)
        .frame(maxWidth: .infinity)
    }
    .scrollDismissesKeyboard(.interactively)
    .onScrollGeometryChange(for: TranscriptGeometry.self) { geometry in
      TranscriptGeometry(
        contentHeight: geometry.contentSize.height, viewportHeight: geometry.containerSize.height,
        nearLatest: geometry.contentSize.height + geometry.contentInsets.bottom
          - geometry.visibleRect.maxY <= 44)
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
    }
    .onScrollPhaseChange { _, phase in
      readerScrolling = [.tracking, .interacting, .decelerating].contains(phase)
    }
    .defaultScrollAnchor(initialSequence == nil ? .bottom : .top, for: .initialOffset)
    .defaultScrollAnchor(followsLatest ? .bottom : nil, for: .sizeChanges)
    .defaultScrollAnchor(.top, for: .alignment)
    .overlay(alignment: .bottomTrailing) { jumpToLatest(proxy) }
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
    .onChange(of: targetSequence) { _, target in
      if target != nil { Task { await position(proxy) } }
    }
    .onChange(of: model.readingSequence) { _, reading in
      guard let reading else { return }
      model.readingSequence = nil
      if targetSequence == nil, !followsLatest { targetSequence = reading }
    }
  }

  private func position(_ proxy: ScrollViewProxy) async {
    guard transcriptLaidOut, let targetSequence, !model.transcriptEntries.isEmpty else { return }
    if model.needsEarlierHistory(for: targetSequence) {
      await model.loadEarlier()
      return
    }
    let messages = model.messages
    let target =
      messages.last {
        ($0.sequence ?? Int.max) <= targetSequence
      } ?? messages.first
    if let target {
      proxy.scrollTo(target.id, anchor: .top)
      self.targetSequence = nil
    }
  }

  private var navigationTitleText: String {
    model.conversation.localOnly == true ? "" : model.conversation.label
  }

  var body: some View {
    ScrollViewReader { proxy in
      GeometryReader { geometry in
        ZStack {
          // A fresh scroll view for arriving history takes its bottom anchor as its initial
          // offset, instead of scrolling down after laying out from the top.
          transcriptScroll(width: geometry.size.width, proxy: proxy)
            .environment(\.attachmentAccount, model.attachmentAccount)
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
          bottomBar(proxy)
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
    .environment(\.qmLiveThread, model.conversation.threadRef)
    .onChange(of: model.conversation.id) {
      Task {
        await app?.runActivitySent(model.conversation, working: model.activeRunID != nil)
      }
    }
    .onChange(of: model.activeRunID) { _, running in
      guard running == nil else { return }
      if RunLiveActivities.drivesLocally {
        RunLiveActivities.show(model.conversation.threadRef, .init(phase: .done))
      } else {
        Task { await app?.endIdleRunActivities() }
      }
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
    .sheet(item: $previewingAttachment) { attachment in
      FilePreviewSheet(
        attachment: attachment, account: model.attachmentAccount, client: model.client)
    }
    .onChange(of: model.client.generation) { model.cancelAttachmentUpload() }
    .sheet(isPresented: $showingWorkers) {
      if let swarm { NavigationStack { NativeSwarmWorkers(model: swarm) } }
    }
    .task(id: model.activeRunID) {
      if swarm == nil, model.conversation.localOnly != true {
        swarm = SwarmModel(client: model.client, sessionID: model.conversation.id)
      }
      await swarm?.load()
    }
    .confirmationDialog(
      approvalToConfirm?.isCredential == true ? "Share this credential?" : "Allow this action?",
      isPresented: Binding(
        get: { approvalToConfirm != nil }, set: { if !$0 { approvalToConfirm = nil } }),
      presenting: approvalToConfirm
    ) { approval in
      approvalChoices(approval)
    } message: { approval in
      Text(approval.command)
    }
    .task {
      if model.conversation.canReply { await model.loadRuntime() }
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
      if phase != .active {
        micPressed = false
        dictation.hold = nil
      }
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
  private var conversationToolbar: some ToolbarContent {
    ToolbarItem(placement: .topBarTrailing) {
      Menu {
        if model.conversation.localOnly != true {
          Button("Agents", systemImage: "point.3.connected.trianglepath.dotted") {
            composerFocused = false
            showingAgents = true
          }
        }
        if model.conversation.surface == "web", model.conversation.canReply {
          NavigationLink {
            VoiceView(client: model.client, conversation: model.conversation)
          } label: {
            Label("Talk to QM", systemImage: "waveform")
          }
        }
        if model.conversation.canReply {
          Button("Model and effort", systemImage: "slider.horizontal.3") { showingRuntime = true }
        }
        if swarm?.view != nil {
          Button("Workers", systemImage: "person.3") {
            composerFocused = false
            showingWorkers = true
          }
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
        if let app, let onShowConversations, model.conversation.localOnly != true,
          model.conversation.archived != true
        {
          Button("Archive", systemImage: "archivebox") {
            Task { await app.update(model.conversation, patch: ["archived": true]) }
            onShowConversations()
          }
          .disabled(app.updatingConversationIDs.contains(model.conversation.id))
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
    if model.conversation.canReply, model.activeRunID != nil,
      !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        || !model.attachments.isEmpty
    {
      ToolbarItem(placement: .topBarTrailing) {
        Button {
          Task { await stop() }
        } label: {
          Image(systemName: "stop.circle")
            .modifier(NativeLoadingPulse(active: stopping))
        }
        .accessibilityLabel(stopping ? "Stopping response" : "Stop response")
        .disabled(stopping)
      }
    }
  }

  @ViewBuilder
  private func jumpToLatest(_ proxy: ScrollViewProxy) -> some View {
    if !followsLatest {
      Button {
        targetSequence = nil
        proxy.scrollTo("transcript", anchor: .bottom)
      } label: {
        Image(systemName: "arrow.down")
          .font(.system(size: 18, weight: .semibold)).frame(width: 44, height: 44)
          .background(QMTheme.paper, in: Circle())
          .overlay(Circle().strokeBorder(QMTheme.border))
          .shadow(color: .black.opacity(0.08), radius: 6, y: 2)
      }
      .accessibilityLabel("Jump to latest message")
      .padding(16)
    }
  }

  @ViewBuilder
  private func approvalChoices(_ approval: Approval) -> some View {
    Button("Approve once") { Task { await decide(approval, approved: true) } }
    if approval.grantModes?.session == true {
      Button("Allow for this session") {
        Task { await decide(approval, approved: true, scope: "session") }
      }
    }
    if approval.grantModes?.always == true {
      Button(
        approval.isCredential ? "Always allow this credential" : "Always allow matching actions"
      ) {
        Task { await decide(approval, approved: true, scope: "always") }
      }
    }
  }

  @ViewBuilder
  private var pinsSection: some View {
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
              MessageMarkdown(
                text: preview, client: model.client, textScale: 0.8,
                textColor: QMTheme.ink.opacity(0.6))
            }
            if let sequence = pin.entrySeq {
              Button("Go to message") {
                followsLatest = false
                targetSequence = sequence
              }
            }
          }.padding(.vertical, 6)
        }
      }
    }
  }

  @ViewBuilder
  private var forkOrigin: some View {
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

  private func approvalCard(_ approval: Approval) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      Label(
        approval.isCredential ? "Credential request" : "Approval needed",
        systemImage: approval.isCredential ? "key.fill" : "hand.raised.fill"
      ).font(.headline)
      if let summary = approval.summary ?? approval.purpose ?? approval.reason {
        Text(summary)
      }
      Text(approval.command).font(.system(.footnote, design: .monospaced)).textSelection(
        .enabled)
      HStack {
        Button(role: .destructive) {
          Task { await decide(approval, approved: false) }
        } label: {
          NativeActionLabel(
            title: "Deny", busyTitle: "Denying…",
            busy: approvalSubmission?.id == approval.id && approvalSubmission?.approved == false)
        }
        Spacer()
        Button {
          approvalToConfirm = approval
        } label: {
          NativeActionLabel(
            title: "Approve once", busyTitle: "Approving…",
            busy: approvalSubmission?.id == approval.id && approvalSubmission?.approved == true)
        }.qmProminentButton()
      }.disabled(model.sending)
    }.padding().background(.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 16))
  }

  @State private var workDisclosure = NativeWorkDisclosureState()

  private func stop() async {
    guard !stopping else { return }
    stopping = true
    defer { stopping = false }
    await model.stop()
  }

  private func decide(_ approval: Approval, approved: Bool, scope: String = "once") async {
    guard !model.sending else { return }
    approvalSubmission = (approval.id, approved)
    defer { approvalSubmission = nil }
    await model.decide(approval, approved: approved, scope: scope)
  }

  private func fork(from messageID: String) async {
    guard !model.forking else { return }
    forkingMessageID = messageID
    defer { forkingMessageID = nil }
    openedConversation = await model.fork(from: messageID)
  }

  private func askAbout(_ message: ChatMessage) async {
    guard !startingSideChat else { return }
    startingSideChat = true
    defer { startingSideChat = false }
    do {
      openedConversation = try await NativeSideChat.start(
        client: model.client, sessionID: model.conversation.id, about: message)
    } catch { model.error = error.localizedDescription }
  }

  private func retryHistory() async {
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

  private var transcript: some View {
    let messages = model.messages
    let liveTimeline = model.liveTimeline
    let forkable = model.forkableMessageIDs
    let timeline = model.timeline.items
    let inherited = timeline.filter { $0.isInherited(in: model.conversation) }
    let current = timeline.filter { !$0.isInherited(in: model.conversation) }
    let visible = inheritedExpanded ? inherited + current : current
    let sections = NativeChatTranscriptSection.grouped(
      visible, activeRunID: model.activeRunID, status: model.workStatus)
    let slack =
      model.conversation.surface == "slack" ? NativeSlackThreadLayout(messages) : nil
    let showSpeakers =
      model.conversation.isShared
      || Set(messages.filter { $0.role == "user" }.compactMap(\.speaker)).count > 1
    return LazyVStack(alignment: .leading, spacing: 16) {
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
              title: "Load earlier messages",
              busyTitle: targetSequence != nil
                ? "Loading selected message…" : "Loading earlier messages…",
              busy: model.loadingEarlier)
          }.disabled(model.loadingEarlier)
        }
        if showsInitialHistoryPlaceholder {
          NativeChatHistoryPlaceholder()
        } else if model.hasLoadedTranscript && model.transcriptEntries.isEmpty
          && model.earlierItems == 0 && visible.isEmpty && model.displayedPartial.isEmpty
          && model.activeRunID == nil && model.pending == nil && model.workStatus == nil
          && model.outgoing == nil
        {
          // A quiet greeting, ChatGPT-style, centred in the space above the composer.
          VStack(spacing: 20) {
            Text("What shall we work on?")
              .font(.custom("IowanOldStyle-Roman", size: 28, relativeTo: .title))
              .foregroundStyle(QMTheme.ink)
              .multilineTextAlignment(.center)
              .frame(maxWidth: .infinity)
            if model.draft.isEmpty, model.attachments.isEmpty, model.conversation.canReply,
              let identity, !model.conversation.isShared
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
          // Glide up with the keyboard rather than snapping to the new centre.
          .animation(.smooth(duration: 0.3), value: composerFocused)
        }
        ForEach(sections) { section in
          VStack(alignment: .leading, spacing: 16) {
            if inheritedExpanded, !inherited.isEmpty, section.items.first?.id == current.first?.id {
              HStack {
                Rectangle().frame(height: 1)
                Text("This conversation").font(.caption).fixedSize()
                Rectangle().frame(height: 1)
              }.foregroundStyle(.secondary)
            }
            if section.isActivity {
              NativeTimelineActivityGroup(
                section: section, client: model.client, user: model.user,
                disclosure: workDisclosure,
                reasoningText: model.reasoningText,
                onShowAgents: {
                  composerFocused = false
                  showingAgents = true
                },
                onInspect: { followsLatest = false })
            } else if let item = section.items.first {
              timelineRow(item, showSpeakers: showSpeakers, forkable: forkable, slack: slack)
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          .id(section.id)
        }
        if let outgoing = model.outgoing {
          // Sent while its photos were still uploading; it goes to QM once they land.
          NativeChatMessageView(
            message: outgoing, client: model.client, showSpeaker: showSpeakers,
            user: model.user)
        }
        if liveTimeline == nil, !model.displayedPartial.isEmpty {
          VStack(alignment: .leading, spacing: 8) {
            MessageMarkdown(text: model.displayedPartial, client: model.client)
          }.accessibilityIdentifier("streamingResponse")
        }
        if model.conversation.canReply {
          ForEach(model.approvals) { approval in approvalCard(approval) }
        }
      }
      .padding(.horizontal, 16)
    }
    .padding(.vertical, 20)
    .frame(maxWidth: .infinity, alignment: .leading)
    .id("transcript")
  }

  private func displayed(_ message: ChatMessage, streaming: Bool) -> ChatMessage {
    guard streaming else { return message }
    var message = message
    message.text = model.displayedPartial
    return message
  }

  @ViewBuilder private func timelineRow(
    _ item: NativeChatTimelineItem, showSpeakers: Bool, forkable: Set<String>,
    slack: NativeSlackThreadLayout?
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
        }
      )
      .accessibilityIdentifier(item.streaming ? "streamingResponse" : "message-\(item.id)")
    case .work, .reasoning:
      EmptyView()
    }
  }

  private func bottomBar(_ proxy: ScrollViewProxy) -> some View {
    VStack(spacing: 0) {
      if model.conversation.localOnly != true {
        NativeAgentTrail(
          client: model.client, user: model.user, conversationID: model.conversation.id,
          promptStartedAt: model.latestPromptAt,
          agentActivity: model.agentActivity,
          isExpanded: $showingAgents,
          onOpen: { conversation in
            showingAgents = false
            composerFocused = false
            openedConversation = conversation
          }
        )
        .disabled(dictation.busy)
      }
      bottomControls(proxy)
    }
    .padding(.horizontal, 16).padding(.vertical, 12)
    .padding(.bottom, navRoom)
    .frame(maxWidth: QMTheme.conversationWidth)
    .frame(maxWidth: .infinity)
    // Leave the bar's 12pt top padding plus a 16pt overlap clear so, as on web, the
    // transcript runs 16pt behind the composer's top edge before the bar turns opaque.
    .background(QMTheme.paper.padding(.top, 12 + 16).ignoresSafeArea(.container, edges: .bottom))
  }

  private func bottomControls(_ proxy: ScrollViewProxy) -> some View {
    VStack(spacing: 0) {
      if let parent = model.conversation.parentSessionId, !parent.isEmpty {
        NavigationLink {
          NativeConversationDestination(client: model.client, user: model.user, sessionID: parent)
        } label: {
          HStack(spacing: 10) {
            NativeAgentAvatar(
              sessionID: model.conversation.id,
              returned: model.conversation.working != true
                && model.conversation.awaitingInput != true
                && model.conversation.lastTurnFailed != true
            )
            .frame(width: 36, height: 36)
            VStack(alignment: .leading, spacing: 3) {
              Text("Read-only agent").font(.subheadline.weight(.medium))
              Text("Open parent conversation").font(.caption).foregroundStyle(.secondary)
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Image(systemName: "arrow.up.left").font(.subheadline)
          }
          .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        }
        .accessibilityHint(
          "This agent updates automatically. View the conversation that delegated this work."
        )
        .accessibilityIdentifier("agentReadOnlyNotice")
        .padding(.bottom, 10)
      }
      if model.conversation.canReply, !dictation.busy {
        NativeSkillSuggestions(client: model.client, draft: $model.draft).disabled(model.sending)
      }
      if model.conversation.canReply, !composerFocused, !dictation.busy {
        QueuedRunsView(
          model: model.queue,
          allowsSteering: !model.conversation.isLinkedRootConversation
        )
      }
      if let error = model.error {
        HStack {
          Text(error).font(.footnote).foregroundStyle(.red)
          if model.hasActionError {
            Button("Dismiss") { model.error = nil }
          } else {
            Button {
              Task { await retryHistory() }
            } label: {
              NativeActionLabel(title: "Retry", busyTitle: "Retrying…", busy: retryingHistory)
            }.disabled(retryingHistory)
          }
        }
        .padding(.bottom, 10)
      }
      if let goal = model.goal {
        HStack(spacing: 10) {
          Image(systemName: goal.paused ? "pause.circle" : "target").font(.footnote)
          VStack(alignment: .leading, spacing: 2) {
            Text(goal.paused ? "Goal paused" : "Pursuing goal")
              .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            Text(goal.objective).font(.footnote).lineLimit(1)
          }
          Spacer(minLength: 0)
          Button {
            Task { await model.cancelGoal() }
          } label: {
            NativeActionLabel(
              title: "Cancel goal", busyTitle: "Cancelling…", busy: model.cancellingGoal
            ).font(.footnote)
          }
          .disabled(model.cancellingGoal)
        }
        .padding(.horizontal, 12).frame(minHeight: 44)
        .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 12))
        .padding(.bottom, 10)
        .accessibilityIdentifier("goalStrip")
      }
      if model.conversation.canReply {
        composer(proxy)
      } else if !model.conversation.isSubagent {
        NativeSlackReplyBar(client: model.client, conversation: model.conversation) {
          if let url = model.conversation.slackURL(workspaceURL: identity?.slackWorkspaceUrl) {
            Link(destination: url) {
              NativeServiceLabel(title: "Open in Slack", service: "slack")
                .font(.subheadline.weight(.medium))
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 12))
            }
          } else if model.conversation.isSlackThread {
            NativeServiceLabel(title: "Continue this conversation in Slack.", service: "slack")
              .font(.footnote).foregroundStyle(.secondary)
          } else {
            Text("This conversation is read-only here.").font(.footnote)
              .foregroundStyle(.secondary)
          }
        }
        .id(model.conversation.id)
      }
    }
    // The composer grows into the dictation panel on one spring applied to the whole bar, so
    // the chrome, the rows above it that hide while dictating, and the buttons all move in
    // one transaction; animating only the composer let the bar snap and the buttons jump.
    // Closing settles without bounce.
    .animation(reduceMotion ? nil : barSpring, value: dictation.busy)
  }

  private var barSpring: Animation {
    .spring(duration: 0.42, bounce: dictation.busy ? 0.16 : 0)
  }

  /// The text leads the panel up so the last lines are never under it, and trails it down.
  private var liftMotion: Animation {
    dictation.busy ? .smooth(duration: 0.26) : .smooth(duration: 0.5)
  }

  private func send(_ proxy: ScrollViewProxy) {
    showingAgents = false
    composerFocused = false
    targetSequence = nil
    proxy.scrollTo("transcript", anchor: .bottom)
    // Photos still uploading: the message shows in the chat now and goes once they land.
    if model.uploading {
      model.sendWhenUploadsFinish()
      return
    }
    if canSend, model.conversation.canReply {
      app?.beginRunActivity(
        model.conversation, prompt: model.draft.trimmingCharacters(in: .whitespacesAndNewlines))
    }
    Task {
      await model.send()
      await app?.runActivitySent(model.conversation, working: model.activeRunID != nil)
    }
  }

  private func composer(_ proxy: ScrollViewProxy) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      // Only the content above the button row swaps; bottom-aligned so the outgoing view
      // stays on the row while the chrome resizes.
      ZStack(alignment: .bottom) {
        if dictation.busy {
          NativeDictationComposer(model: dictation)
            .transition(
              .asymmetric(
                insertion: .opacity, removal: .opacity.animation(.easeOut(duration: 0.12))))
        } else {
          VStack(alignment: .leading, spacing: 6) {
            if model.composerShowsAttachments {
              attachmentStrip
            }
            composerTextField
            if let error = dictation.error {
              NativeAudioPermissionNotice(message: error, permission: dictation.permissionError)
                .padding(.horizontal, 8)
            }
            if model.uploading, !model.canSendBeforeUploadsLand,
              let uploadingName = model.uploadingName
            {
              NativeChatUploadStatus(filename: uploadingName)
                .padding(.horizontal, 8)
            }
          }
          .transition(.opacity)
        }
      }
      // One button row for both states, so the plus becomes ✕ and send stays send in exactly
      // the same spots instead of two rows crossfading while the chrome resizes.
      HStack(spacing: 6) {
        if dictation.busy {
          NativeDictationDiscardButton(model: dictation)
            .transition(.opacity)
        } else {
          if model.conversation.canAttachFiles {
            AttachmentPicker(
              uploading: model.uploading, error: $model.error, onSelect: model.addAttachments
            )
            .disabled(model.sending)
            .transition(.opacity)
          }
          if !dynamicTypeSize.isAccessibilitySize || verticalSizeClass == .compact {
            modelSelector.transition(.opacity)
          }
        }
        Spacer(minLength: 0)
        if dictation.busy, !micPressed {
          NativeDictationSendButton(model: dictation)
            .transition(.opacity)
        } else {
          NativeDictationMicButton(model: dictation, pressed: $micPressed) {
            composerFocused = false
            liftsTranscript = followsLatest
            dictationLift = expectedDictationLift
            dictation.start()
          }
          .disabled(model.sending)
          .transition(.opacity)
          if !dictation.busy, model.activeRunID != nil,
            model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            model.attachments.isEmpty
          {
            Button {
              Task { await stop() }
            } label: {
              Image(systemName: "stop.fill")
                .font(.system(size: 12, weight: .bold))
                .modifier(NativeLoadingPulse(active: stopping))
                .foregroundStyle(QMTheme.paper)
                .composerCircle(QMTheme.ink)
            }
            .accessibilityLabel(stopping ? "Stopping response" : "Stop response")
            .disabled(stopping)
            .transition(.opacity)
          } else if !dictation.busy, hasDraft || model.sending {
            // Hidden until there is something to send, so an empty composer shows no dead button.
            Button {
              send(proxy)
            } label: {
              ComposerSendLabel(enabled: canSend, sending: model.sending)
                .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: model.sending)
            }
            .accessibilityLabel(model.activeRunID == nil ? "Send message" : "Queue message")
            .disabled(!canSend)
            .transition(.opacity)
          }
        }
      }
      .animation(reduceMotion ? nil : .snappy(duration: 0.2), value: hasDraft)
      if !dictation.busy, dynamicTypeSize.isAccessibilitySize, verticalSizeClass != .compact {
        modelSelector
      }
    }
    .padding(8)
    // Behind the content but above the composer fill, so the glow tints the panel from its
    // edges inward without covering the text.
    .background {
      if dictation.busy { NativeDictationGlow(model: dictation) }
    }
    .composerChrome()
    // A soft tap as the panel opens, matching the drawer's haptic.
    .sensoryFeedback(trigger: dictation.busy) { _, open in
      open ? .impact(flexibility: .soft, intensity: 0.7) : nil
    }
    // Dictated text joins the draft; the send button also sends it, while tapping the
    // waveform leaves it in the field to edit.
    .onChange(of: dictation.completedText) { _, text in
      guard let text else { return }
      model.draft = NativeDictationModel.appending(text, to: model.draft)
      model.saveDraft()
      if dictation.sendsWhenDone, canSend { send(proxy) } else { composerFocused = true }
    }
  }

  /// Draft attachments sit inside the composer, above the text, so the field grows to hold
  /// them rather than stacking a separate row above it.
  private var attachmentStrip: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 8) {
        ForEach(model.attachments) { attachment in
          if attachment.mimetype.hasPrefix("image/") {
            Button {
              composerFocused = false
              previewingAttachment = attachment
            } label: {
              DraftImageThumbnail(attachment: attachment, account: model.attachmentAccount)
                .frame(width: 80, height: 80)
                .clipShape(RoundedRectangle(cornerRadius: 16))
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Preview \(attachment.name)")
            .overlay(alignment: .topTrailing) {
              Button {
                model.attachments.removeAll { $0.id == attachment.id }
              } label: {
                Image(systemName: "xmark")
                  .font(.system(size: 10, weight: .bold))
                  .foregroundStyle(.white)
                  .frame(width: 22, height: 22)
                  .background(.black.opacity(0.65), in: Circle())
                  .padding(6)
                  .frame(width: 44, height: 44, alignment: .topTrailing)
                  .contentShape(Rectangle())
              }
              .accessibilityLabel("Remove \(attachment.name)")
              .disabled(model.sending)
            }
          } else {
            HStack(spacing: 8) {
              Button {
                composerFocused = false
                previewingAttachment = attachment
              } label: {
                Label(attachment.name, systemImage: "doc")
                  .lineLimit(1).frame(minHeight: 44)
              }
              .buttonStyle(.plain)
              .accessibilityLabel("Preview \(attachment.name)")
              Button {
                model.attachments.removeAll { $0.id == attachment.id }
              } label: {
                Image(systemName: "xmark.circle.fill")
                  .frame(width: 44, height: 44)
                  .contentShape(Rectangle())
              }.accessibilityLabel("Remove \(attachment.name)")
                .disabled(model.sending)
            }
            .font(.footnote).padding(.leading, 12).padding(.trailing, 4)
            .frame(minHeight: 44)
            .overlay { Capsule().strokeBorder(QMTheme.border, lineWidth: 1) }
          }
        }
        let tiles = model.pendingUploads.filter(\.showsAsTile)
        ForEach(Array(tiles.enumerated()), id: \.element.id) { index, pending in
          if let preview = pending.preview {
            Image(preview, scale: 1, label: Text("Uploading photo")).resizable().scaledToFill()
              .frame(width: 80, height: 80)
              .clipShape(RoundedRectangle(cornerRadius: 16))
          } else {
            UploadingImageTile(phase: Double(model.attachments.count + index))
              .frame(width: 80, height: 80)
          }
        }
      }
    }
    .padding(.horizontal, 4).padding(.top, 4)
  }

  private var composerTextField: some View {
    let placeholder = model.activeRunID == nil ? "Message QM" : "Queue a message"
    return ComposerField(
      text: $model.draft, focused: $composerFocused, placeholder: placeholder,
      maxLines: verticalSizeClass == .compact ? 1 : dynamicTypeSize.isAccessibilitySize ? 3 : 8,
      acceptsImagePaste: model.conversation.canAttachFiles, onPasteImages: model.addAttachments
    )
    .overlay(alignment: .topLeading) {
      if model.draft.isEmpty {
        Text(placeholder).foregroundStyle(Color(uiColor: .placeholderText))
          .allowsHitTesting(false).accessibilityHidden(true)
      }
    }
    .padding(.horizontal, 8).padding(.top, 8)
    .disabled(model.sending)
  }

  private var modelSelector: some View {
    ComposerModelSelector(
      model: model, scopeID: model.conversation.scopeId, showingRuntime: $showingRuntime)
  }
}

struct ComposerModelSelector: View {
  let model: ChatModel
  let scopeID: String
  @Binding var showingRuntime: Bool

  var body: some View {
    Button {
      showingRuntime = true
    } label: {
      HStack(spacing: 5) {
        if let configuration = model.runtimeConfiguration, let runtime = model.effectiveRuntime {
          ModelLogo(provider: ModelBrand.provider(runtime.modelId, configuration), size: 20)
        }
        Text(model.runtimeLabel).lineLimit(1)
        Image(systemName: "chevron.down").font(.system(size: 12, weight: .semibold))
      }
      .font(.footnote.weight(.medium))
      .padding(.horizontal, 8).frame(minHeight: 44)
    }
    .modelPicker(isPresented: $showingRuntime, model: model)
    .accessibilityLabel("Model and effort: \(model.runtimeLabel)")
    .accessibilityValue(model.runtimeDetail ?? "Workspace default")
    .disabled(model.sending)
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
}

struct ComposerSendLabel: View {
  let enabled: Bool
  var sending = false

  var body: some View {
    Group {
      if sending {
        NativeWave().foregroundStyle(QMTheme.paper)
          .transition(.opacity.combined(with: .scale(scale: 0.8)))
      } else {
        Image(systemName: "arrow.up").font(.system(size: 14, weight: .bold))
          .transition(.opacity.combined(with: .scale(scale: 0.8)))
      }
    }
    .foregroundStyle(QMTheme.paper)
    .composerCircle(QMTheme.ink.opacity(enabled ? 1 : 0.25))
  }
}

extension View {
  /// The composer's round buttons: a 32pt circle inside a full 44pt tap target.
  func composerCircle(_ fill: Color) -> some View {
    frame(width: 32, height: 32)
      .background(fill, in: Circle())
      .frame(width: 44, height: 44)
      .contentShape(Rectangle())
  }
}

private struct TranscriptGeometry: Equatable {
  let contentHeight: CGFloat
  let viewportHeight: CGFloat
  let nearLatest: Bool

  func sizeChanged(since previous: Self) -> Bool {
    contentHeight != previous.contentHeight || viewportHeight != previous.viewportHeight
  }
}

// Reads the drawer state on its own, so opening the drawer doesn't re-render the transcript.
private struct DrawerOpenWatcher: View {
  @Environment(\.conversationDrawerOpen) private var open
  let onOpen: () -> Void

  var body: some View {
    Color.clear.onChange(of: open) { _, open in
      if open { onOpen() }
    }
  }
}

/// Stands in for a photo while it uploads: the same size and shape as the thumbnail it
/// becomes, so the composer doesn't shift when the image arrives. Soft patches in the
/// dictation glow's colours drift slowly across a quiet grey; each tile starts at its own
/// phase so a row of them doesn't move in lockstep. Reduce Motion holds them still.
struct UploadingImageTile: View {
  var phase: Double = 0
  var cornerRadius: CGFloat = 16
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.colorScheme) private var colorScheme

  private struct Patch {
    let color: Color
    let speed: Double
    let offset: Double
  }

  private static let patches = [
    Patch(color: NativeDictationGlow.blue, speed: 0.9, offset: 0),
    Patch(color: NativeDictationGlow.violet, speed: 0.7, offset: 2.1),
    Patch(color: NativeDictationGlow.pink, speed: 0.8, offset: 4.2),
    Patch(color: NativeDictationGlow.sky, speed: 0.6, offset: 5.3),
  ]

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: cornerRadius)
    TimelineView(.animation(minimumInterval: 1.0 / 30, paused: reduceMotion)) { timeline in
      let time = reduceMotion ? 0 : timeline.date.timeIntervalSinceReferenceDate
      ZStack {
        Color.primary.opacity(0.06)
        ForEach(Self.patches.indices, id: \.self) { index in
          let patch = Self.patches[index]
          let t = time * patch.speed + patch.offset + phase * 1.3
          Circle()
            .fill(patch.color.opacity(colorScheme == .dark ? 0.32 : 0.22))
            .frame(width: 60, height: 60)
            .blur(radius: 16)
            .offset(x: 22 * cos(t), y: 22 * sin(t * 1.3 + 0.5))
        }
      }
    }
    .clipShape(shape)
    .accessibilityElement()
    .accessibilityLabel("Uploading photo")
  }
}
