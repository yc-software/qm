import AVFAudio
import SwiftUI

struct ChatView: View {
  @State private var model: ChatModel
  var initialSequence: Int? = nil
  @State private var targetSequence: Int?
  @State private var pinsExpanded = false
  @State private var dictation: NativeDictationModel
  @State private var suggestions: NativeSuggestedActivitiesModel
  @State private var inheritedExpanded = false
  @State private var heading: String?
  @Environment(\.scenePhase) private var phase
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @Environment(\.verticalSizeClass) private var verticalSizeClass
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.qmIdentity) private var identity
  @Environment(AppModel.self) private var app: AppModel?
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
  @State private var showingWorkers = false
  @State private var swarm: SwarmModel?
  @State private var composerFocused = false
  @State private var composerCursor: Int?
  @State private var micPressed = false
  @State private var talking = false
  @State private var widenedApproval = "once"
  @State private var approvalReceipt: NativeApprovalReceipt?
  @State private var mentionSend: MentionSend?
  @Environment(\.shellNavRoom) private var navRoom

  init(
    model: ChatModel, initialSequence: Int? = nil
  ) {
    _model = State(initialValue: model)
    _dictation = State(
      initialValue: NativeDictationModel(
        provider: WorkspaceSpeechToTextProvider(client: model.client)))
    _suggestions = State(initialValue: NativeSuggestedActivitiesModel(client: model.client))
    self.initialSequence = initialSequence
    _targetSequence = State(initialValue: initialSequence)
    _followsLatest = State(initialValue: initialSequence == nil)
    _inheritedExpanded = State(initialValue: initialSequence != nil)
  }

  private var hasDraft: Bool {
    !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      || !model.attachments.isEmpty
  }

  private var canSend: Bool {
    hasDraft && !dictation.busy && !model.sending && !model.uploading && !model.runtimeUnavailable
  }

  private var canSteer: Bool {
    model.activeRunID != nil && !model.conversation.isLinkedRootConversation && !stopping
  }

  private var willSteer: Bool { model.alwaysSteer && canSteer }

  private func sendLabel(steer: Bool) -> String {
    if model.activeRunID == nil { return "Send message" }
    return steer ? "Steer the running task" : "Queue for after this turn"
  }

  private var approvals: [Approval] { model.conversation.canReply ? model.approvals : [] }

  private var approvalsDocked: Bool {
    !approvals.isEmpty && model.activeRunID == nil && !model.settling
  }

  private var declinedByReply: [Approval] {
    approvalsDocked ? approvals.filter { model.blocksThisChat($0) } : []
  }

  var composerApproves: Bool { approvalsDocked && !hasDraft && !dictation.busy }

  private var approvalScope: Binding<String> {
    Binding {
      Approval.offeredScopes(approvals).contains(widenedApproval) ? widenedApproval : "once"
    } set: {
      widenedApproval = $0
    }
  }

  private func decide(_ decided: [Approval], approved: Bool, scope: String) {
    let whole = decided.count == approvals.count
    let docked = approvalsDocked
    Task {
      guard await model.decide(decided, approved: approved, scope: scope), docked, whole else {
        return
      }
      approvalReceipt = NativeApprovalReceipt(decided, approved: approved, scope: scope)
    }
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
      if attachment.pastedCharacters == nil {
        FilePreviewSheet(
          attachment: attachment, account: model.attachmentAccount, client: model.client)
      } else {
        PastedTextSheet(attachment: attachment, account: model.attachmentAccount) { text in
          let inserted = DraftInsertion.block(text, into: model.draft, at: composerCursor)
          model.draft = inserted.draft
          composerCursor = inserted.cursor
          model.attachments.removeAll { $0.id == attachment.id }
          composerFocused = true
        } onRemove: {
          model.attachments.removeAll { $0.id == attachment.id }
        }
      }
    }
    .modifier(
      AttachmentDrop(
        enabled: model.conversation.canReply && model.conversation.canAttachFiles
          && model.acceptsAttachments,
        onSelect: model.addAttachments)
    )
    .navigationDestination(isPresented: $talking) {
      VoiceView(client: model.client, conversation: model.conversation)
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
    .task {
      guard model.conversation.canReply else { return }
      async let runtime: Void = model.loadRuntime()
      await model.loadComposerContext()
      await runtime
    }
    .confirmationDialog(
      "Add \(NativeMentionText.names(mentionSend?.people ?? [])) to this chat?",
      isPresented: Binding {
        mentionSend != nil
      } set: {
        if !$0 { mentionSend = nil }
      },
      titleVisibility: .visible, presenting: mentionSend
    ) { pending in
      Button("Add and send") { deliver(pending, adding: pending.people) }
      Button("Send without adding") {
        model.mentions.decline(pending.people)
        deliver(pending)
      }
      Button("Cancel", role: .cancel) {}
    } message: { _ in
      Text(
        model.conversation.localOnly == true
          ? "They will be able to read and reply in this chat."
          : "They will be able to read the whole chat, including earlier messages.")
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
    .onChange(of: model.approvals.map(\.id)) { widenedApproval = "once" }
    .task(id: approvalReceipt?.id) {
      do { try await Task.sleep(for: .milliseconds(2600)) } catch { return }
      approvalReceipt = nil
    }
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
          Button("Subagents", systemImage: "point.3.connected.trianglepath.dotted") {
            composerFocused = false
            showingAgents = true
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
            Text(pin.text ?? pin.preview ?? "Pinned message").textSelection(.enabled)
            if pin.text != nil, let preview = pin.preview {
              Text(preview).font(.caption).foregroundStyle(.secondary)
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

  @State private var workDisclosure = NativeWorkDisclosureState()

  private func stop() async {
    guard !stopping else { return }
    stopping = true
    defer { stopping = false }
    await model.stop()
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
        if liveTimeline == nil, !model.displayedPartial.isEmpty {
          VStack(alignment: .leading, spacing: 8) {
            MessageMarkdown(text: model.displayedPartial, client: model.client)
          }.accessibilityIdentifier("streamingResponse")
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

  private func bottomBar(_ proxy: ScrollViewProxy, viewport: CGFloat) -> some View {
    bottomControls(proxy, viewport: viewport)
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

  private func bottomControls(_ proxy: ScrollViewProxy, viewport: CGFloat) -> some View {
    VStack(spacing: 0) {
      if let parent = model.conversation.parentSessionId, !parent.isEmpty {
        NavigationLink {
          NativeConversationDestination(client: model.client, user: model.user, sessionID: parent)
        } label: {
          HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
              Text("Read-only subagent").font(.subheadline.weight(.medium))
              Text("Open parent conversation").font(.caption).foregroundStyle(.secondary)
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Image(systemName: "arrow.up.left").font(.subheadline)
          }
          .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        }
        .accessibilityHint(
          "This subagent updates automatically. View the conversation that delegated this work."
        )
        .accessibilityIdentifier("agentReadOnlyNotice")
        .padding(.bottom, 10)
      }
      if let suggestion = model.suggestedPrompt, model.draft.isEmpty, !dictation.busy {
        Button {
          model.draft = suggestion
          model.saveDraft()
          composerFocused = true
        } label: {
          Label(suggestion, systemImage: "arrow.turn.down.right").font(.footnote).lineLimit(1)
            .padding(.horizontal, 12).frame(minHeight: 44)
            .background(QMTheme.surface, in: Capsule())
        }
        .buttonStyle(.plain)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityLabel("Use suggestion: \(suggestion)")
        .padding(.bottom, 10)
      }
      if model.conversation.canReply, !dictation.busy {
        NativeSkillSuggestions(client: model.client, draft: $model.draft).disabled(model.sending)
        NativeMentionSuggestions(model: model.mentions, draft: $model.draft)
      }
      if model.conversation.canReply, !dictation.busy {
        QueuedRunsView(
          model: model.queue,
          allowsSteering: !model.conversation.isLinkedRootConversation,
          compact: composerFocused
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
        let streaming = model.activeRunID != nil
        HStack(spacing: 10) {
          if model.conversation.canReply, !streaming {
            Button {
              Task { await model.resumeGoal() }
            } label: {
              Image(systemName: "play.fill").font(.footnote)
                .frame(width: 32, height: 44).contentShape(Rectangle())
            }
            .accessibilityLabel("Resume goal")
            .disabled(
              model.resumingGoal || model.cancellingGoal || model.sending || model.uploading)
          } else {
            Image(systemName: goal.paused ? "pause" : "target").font(.footnote)
          }
          VStack(alignment: .leading, spacing: 2) {
            Text(goal.paused ? "Goal paused" : streaming ? "Pursuing goal" : "Goal")
              .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            Text(goal.objective).font(.footnote).lineLimit(1)
            TimelineView(.periodic(from: .now, by: 1)) { context in
              Text(goal.workedLabel(runningAt: streaming ? context.date : nil))
                .font(.caption2).foregroundStyle(.secondary).monospacedDigit()
            }
          }
          Spacer(minLength: 0)
          if model.conversation.canReply {
            Button {
              Task { await model.cancelGoal() }
            } label: {
              Image(systemName: "xmark").font(.footnote)
                .frame(width: 32, height: 44).contentShape(Rectangle())
            }
            .accessibilityLabel(model.cancellingGoal ? "Cancelling goal" : "Cancel goal")
            .disabled(model.cancellingGoal || model.resumingGoal)
          }
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 12).frame(minHeight: 44)
        .background(QMTheme.surface, in: RoundedRectangle(cornerRadius: 12))
        .padding(.bottom, 10)
        .accessibilityIdentifier("goalStrip")
      }
      if model.conversation.canReply, !model.attachments.isEmpty, !dictation.busy {
        ScrollView(.horizontal) {
          HStack {
            ForEach(model.attachments) { attachment in
              HStack(spacing: 8) {
                Button {
                  composerFocused = false
                  previewingAttachment = attachment
                } label: {
                  HStack(spacing: 8) {
                    AttachmentThumbnail(attachment: attachment, account: model.attachmentAccount)
                    Text(attachment.label).lineLimit(1)
                  }
                  .frame(minHeight: 44)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(
                  attachment.pastedCharacters == nil
                    ? "Preview \(attachment.name)" : "View pasted text")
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
              .frame(minHeight: 44).background(QMTheme.surface, in: Capsule())
            }
          }
        }
        .padding(.bottom, 10)
      }
      if model.conversation.localOnly != true {
        NativeAgentTrail(
          client: model.client, user: model.user, conversationID: model.conversation.id,
          promptStartedAt: model.latestPromptAt,
          agentActivity: model.agentActivity,
          tucked: model.conversation.canReply, listLimit: viewport * 0.42,
          isExpanded: $showingAgents,
          onOpen: { conversation in
            showingAgents = false
            composerFocused = false
            openedConversation = conversation
          },
          onAsking: { Task { await model.loadApprovals() } }
        )
        .disabled(dictation.busy)
      }
      if model.conversation.canReply {
        composer(proxy, viewport: viewport)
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
            NativeServiceLabel(
              title: "This conversation is read-only here. Reply in Slack.", service: "slack"
            )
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
    .task(id: model.nextPromptKey) { await model.suggestNextPrompt() }
  }

  private var barSpring: Animation {
    .spring(duration: 0.42, bounce: dictation.busy ? 0.16 : 0)
  }

  /// The text leads the panel up so the last lines are never under it, and trails it down.
  private var liftMotion: Animation {
    dictation.busy ? .smooth(duration: 0.26) : .smooth(duration: 0.5)
  }

  private func send(
    _ proxy: ScrollViewProxy, steer: Bool? = nil, declining declined: [Approval] = []
  ) {
    let people = model.mentions.pending(model.draft)
    let pending = MentionSend(
      proxy: proxy, steer: steer ?? willSteer, declined: declined, people: people)
    if people.isEmpty {
      deliver(pending)
    } else {
      mentionSend = pending
    }
  }

  private func deliver(_ pending: MentionSend, adding people: [ChatMember] = []) {
    showingAgents = false
    composerFocused = false
    targetSequence = nil
    pending.proxy.scrollTo("transcript", anchor: .bottom)
    let declined = pending.declined
    Task {
      guard
        await model.send(
          steer: pending.steer, decliningApprovals: !declined.isEmpty, adding: people),
        !declined.isEmpty
      else { return }
      approvalReceipt = NativeApprovalReceipt(declined, approved: false, scope: "once")
    }
  }

  @ViewBuilder private func composerApprovals(viewport: CGFloat) -> some View {
    if !approvals.isEmpty {
      NativeApprovalCard(
        approvals: approvals, scope: approvalScope, viewport: viewport,
        approves: !composerApproves && declinedByReply.isEmpty,
        declining: hasDraft && !declinedByReply.isEmpty, busy: model.sending
      ) { decided, approved, scope in
        decide(decided, approved: approved, scope: scope)
      }
      .padding(.horizontal, 8).padding(.top, 6).padding(.bottom, 4)
      Rectangle().fill(QMTheme.border).frame(height: 1).padding(.horizontal, -8)
    } else if let approvalReceipt {
      NativeApprovalReceiptRow(receipt: approvalReceipt)
        .padding(.horizontal, 8).padding(.top, 6)
        .transition(.opacity)
    }
  }

  private var approveButton: some View {
    let shown = approvals
    let scope = approvalScope.wrappedValue
    return Button {
      decide(shown, approved: true, scope: scope)
    } label: {
      NativeApprovalPill(title: Approval.approveLabel(shown.count, scope: scope, short: true))
    }
    .buttonStyle(.plain)
    .accessibilityLabel(Approval.approveLabel(shown.count, scope: scope))
    .accessibilityIdentifier("approvalApprove")
    .keyboardShortcut(.return, modifiers: .command)
    .disabled(model.sending || model.uploading)
  }

  private func sendButton(_ proxy: ScrollViewProxy) -> some View {
    let steer = willSteer
    return Button {
      send(proxy, steer: steer)
    } label: {
      ComposerSendLabel(
        enabled: canSend, sending: model.sending && !model.deciding,
        symbol: model.activeRunID == nil
          ? "arrow.up" : steer ? "arrow.turn.down.right" : "text.append"
      )
      .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: model.sending)
    }
    .accessibilityLabel(sendLabel(steer: steer))
    .keyboardShortcut(.return, modifiers: .command)
    .contextMenu {
      if canSteer, canSend {
        Button(
          sendLabel(steer: !steer),
          systemImage: steer ? "text.append" : "arrow.turn.down.right"
        ) {
          send(proxy, steer: !steer)
        }
      }
    }
    .disabled(!canSend)
  }

  private var stopButton: some View {
    Button {
      Task { await stop() }
    } label: {
      Image(systemName: "stop.fill")
        .font(.system(size: 12, weight: .bold))
        .modifier(NativeLoadingPulse(active: stopping))
        .foregroundStyle(hasDraft ? QMTheme.ink : QMTheme.paper)
        .composerCircle(hasDraft ? QMTheme.ink.opacity(0.08) : QMTheme.ink)
    }
    .accessibilityLabel(stopping ? "Stopping response" : "Stop response")
    .disabled(stopping)
  }

  private func declineAndSendButton(_ proxy: ScrollViewProxy) -> some View {
    let declined = declinedByReply
    return Button {
      send(proxy, declining: declined)
    } label: {
      NativeApprovalPill(
        title: declined.count > 1
          ? "Decline all \(declined.count), send reply" : "Decline, send reply",
        prominent: false)
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("approvalDeclineSend")
    .disabled(!canSend)
  }

  private var composerPlaceholder: String {
    if model.deciding { return "Sending your decision…" }
    if !declinedByReply.isEmpty { return "Or say what to change" }
    if model.activeRunID == nil { return "Ask anything" }
    guard canSteer else { return "Queue a message for after this turn…" }
    return willSteer
      ? "Steer the running task… (hold send to queue)"
      : "Queue a message for after this turn… (hold send to steer)"
  }

  private func composer(_ proxy: ScrollViewProxy, viewport: CGFloat) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      if !dictation.busy {
        composerApprovals(viewport: viewport)
        RuntimeNotice(model: model) { showingRuntime = true }
      }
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
            composerTextField
            if let error = dictation.error {
              NativeAudioPermissionNotice(message: error, permission: dictation.permissionError)
                .padding(.horizontal, 8)
            }
            if model.uploading, let uploadingName = model.uploadingName {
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
          if !dictation.unavailable {
            NativeDictationMicButton(model: dictation, pressed: $micPressed) {
              composerFocused = false
              liftsTranscript = followsLatest
              dictationLift = expectedDictationLift
              dictation.start()
            }
            .disabled(model.sending)
            .transition(.opacity)
          }
          if !dictation.busy, !dictation.unavailable, model.conversation.surface == "web",
            model.conversation.localOnly != true
          {
            Button {
              composerFocused = false
              talking = true
            } label: {
              Image(systemName: "waveform")
                .font(.system(size: 18))
                .foregroundStyle(QMTheme.ink)
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Talk to QM")
            .disabled(model.sending)
            .transition(.opacity)
          }
          if composerApproves {
            approveButton.transition(.opacity)
          } else if !dictation.busy {
            if model.activeRunID != nil {
              stopButton.transition(.opacity)
            }
            if hasDraft, !declinedByReply.isEmpty {
              declineAndSendButton(proxy).transition(.opacity)
            } else if hasDraft || model.sending {
              sendButton(proxy).transition(.opacity)
            }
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
      let inserted = DraftInsertion.spoken(text, into: model.draft, at: composerCursor)
      model.draft = inserted.draft
      composerCursor = inserted.cursor
      model.saveDraft()
      if dictation.sendsWhenDone, canSend, declinedByReply.isEmpty {
        send(proxy)
      } else {
        composerFocused = true
      }
    }
  }

  private var composerTextField: some View {
    let placeholder = composerPlaceholder
    let chat = model
    var pasteText: ((String) -> Void)?
    if chat.acceptsAttachments { pasteText = { chat.addPastedText($0) } }
    return ComposerField(
      text: Binding {
        model.draft
      } set: {
        model.draft = $0
        if model.hasActionError { model.error = nil }
      }, focused: $composerFocused, cursor: $composerCursor,
      placeholder: placeholder,
      maxLines: verticalSizeClass == .compact ? 1 : dynamicTypeSize.isAccessibilitySize ? 3 : 8,
      acceptsImagePaste: model.conversation.canAttachFiles, onPasteImages: model.addAttachments,
      onPasteText: pasteText
    )
    .overlay(alignment: .topLeading) {
      if model.draft.isEmpty {
        Text(placeholder).foregroundStyle(Color(uiColor: .placeholderText))
          .allowsHitTesting(false).accessibilityHidden(true)
      }
    }
    .padding(.horizontal, 8).padding(.top, 8)
  }

  private var modelSelector: some View {
    Button {
      showingRuntime = true
    } label: {
      HStack(spacing: 5) {
        if let configuration = model.runtimeConfiguration, let draft = model.runtimeDraft {
          ModelLogo(provider: ModelBrand.provider(draft.model, configuration), size: 20)
          Text(model.runtimeLabel).lineLimit(1).layoutPriority(1)
          Text(RuntimeSelection.effortLabel(draft.effort)).lineLimit(1)
            .foregroundStyle(.secondary)
          if draft.fast || configuration.isUltrafast(draft.model) {
            Image(systemName: "bolt.fill").font(.system(size: 10))
          }
        } else {
          Text(model.runtimeLabel).lineLimit(1)
        }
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
        NativeWave().foregroundStyle(QMTheme.paper)
          .transition(.opacity.combined(with: .scale(scale: 0.8)))
      } else {
        Image(systemName: symbol).font(.system(size: 14, weight: .bold))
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

private struct MentionSend {
  let proxy: ScrollViewProxy
  let steer: Bool
  let declined: [Approval]
  let people: [ChatMember]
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
