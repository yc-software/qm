import SwiftUI

struct ChatComposer: View {
  @Bindable var model: ChatModel
  let dictation: NativeDictationModel
  let viewport: CGFloat
  @Binding var composerFocused: Bool
  @Binding var showingAgents: Bool
  @Binding var showingRuntime: Bool
  @Binding var openedConversation: Conversation?
  let retryingHistory: Bool
  let retryHistory: () async -> Void
  let toLatest: () -> Void
  let liftTranscript: () -> Void
  @State var composerModel = ComposerModel()
  @State var composerCursor: Int?
  @State var micPressed = false
  @State var talking = false
  @State var mentionSend: MentionSend?
  @State var previewingAttachment: UploadAttachment?
  @State var stopping = false
  @State var widenedApproval = "once"
  @State var approvalReceipt: NativeApprovalReceipt?
  @Environment(\.scenePhase) var phase
  @Environment(\.dynamicTypeSize) var dynamicTypeSize
  @Environment(\.verticalSizeClass) var verticalSizeClass
  @Environment(\.accessibilityReduceMotion) var reduceMotion
  @Environment(\.qmIdentity) var identity

  var approvals: [Approval] { model.conversation.canReply ? model.approvals : [] }

  var approvalsDocked: Bool {
    !approvals.isEmpty && model.activeRunID == nil && !model.settling
  }

  var declinedByReply: [Approval] {
    approvalsDocked ? approvals.filter { model.blocksThisChat($0) } : []
  }

  var composerApproves: Bool { approvalsDocked && !hasDraft && !dictation.busy }

  var approvalScope: Binding<String> {
    Binding {
      Approval.offeredScopes(approvals).contains(widenedApproval) ? widenedApproval : "once"
    } set: {
      widenedApproval = $0
    }
  }

  func decide(_ decided: [Approval], approved: Bool, scope: String) {
    let whole = decided.count == approvals.count
    let docked = approvalsDocked
    Task {
      guard await model.decide(decided, approved: approved, scope: scope), docked, whole else {
        return
      }
      approvalReceipt = NativeApprovalReceipt(decided, approved: approved, scope: scope)
    }
  }

  func stop() async {
    guard !stopping else { return }
    stopping = true
    defer { stopping = false }
    await model.stop()
  }

  var hasDraft: Bool {
    !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      || !model.attachments.isEmpty
  }

  var canSend: Bool {
    hasDraft && !dictation.busy && !model.sending && !model.uploading && !model.runtimeUnavailable
  }

  var canSteer: Bool {
    model.activeRunID != nil && !model.conversation.isLinkedRootConversation && !stopping
  }

  var willSteer: Bool { composerModel.alwaysSteer && canSteer }

  func sendLabel(steer: Bool) -> String {
    if model.activeRunID == nil { return "Send message" }
    return steer ? "Steer the running task" : "Queue for after this turn"
  }
  var body: some View {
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
      if let suggestion = composerModel.suggestedPrompt(model), model.draft.isEmpty, !dictation.busy
      {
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
        composer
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
    .task(id: ComposerModel.nextPromptKey(model)) { await composerModel.suggestNextPrompt(model) }
    .task {
      if model.conversation.canReply { await composerModel.loadSteerPreference(model.client) }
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
    .navigationDestination(isPresented: $talking) {
      VoiceView(client: model.client, conversation: model.conversation)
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
    .onChange(of: phase) { _, phase in
      if phase != .active {
        micPressed = false
        dictation.hold = nil
      }
    }
    .onChange(of: model.approvals.map(\.id)) { widenedApproval = "once" }
    .task(id: approvalReceipt?.id) {
      do { try await Task.sleep(for: .milliseconds(2600)) } catch { return }
      approvalReceipt = nil
    }
  }

  var barSpring: Animation {
    .spring(duration: 0.42, bounce: dictation.busy ? 0.16 : 0)
  }

  func send(steer: Bool? = nil, declining declined: [Approval] = []) {
    let people = model.mentions.pending(model.draft)
    let pending = MentionSend(steer: steer ?? willSteer, declined: declined, people: people)
    if people.isEmpty {
      deliver(pending)
    } else {
      mentionSend = pending
    }
  }

  func deliver(_ pending: MentionSend, adding people: [ChatMember] = []) {
    showingAgents = false
    composerFocused = false
    toLatest()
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

  @ViewBuilder var composerApprovals: some View {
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

  var approveButton: some View {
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

  var sendButton: some View {
    let steer = willSteer
    return Button {
      send(steer: steer)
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
          send(steer: !steer)
        }
      }
    }
    .disabled(!canSend)
  }

  var stopButton: some View {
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

  var declineAndSendButton: some View {
    let declined = declinedByReply
    return Button {
      send(declining: declined)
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

  var composerPlaceholder: String {
    if model.deciding { return "Sending your decision…" }
    if !declinedByReply.isEmpty { return "Or say what to change" }
    if model.activeRunID == nil { return "Ask anything" }
    guard canSteer else { return "Queue a message for after this turn…" }
    return willSteer
      ? "Steer the running task… (hold send to queue)"
      : "Queue a message for after this turn… (hold send to steer)"
  }

  var composer: some View {
    VStack(alignment: .leading, spacing: 6) {
      if !dictation.busy {
        composerApprovals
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
              liftTranscript()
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
              declineAndSendButton.transition(.opacity)
            } else if hasDraft || model.sending {
              sendButton.transition(.opacity)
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
        send()
      } else {
        composerFocused = true
      }
    }
  }

  var composerTextField: some View {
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

  var modelSelector: some View {
    Button {
      showingRuntime = true
    } label: {
      HStack(spacing: 5) {
        if let configuration = model.runtimeConfiguration, let draft = model.runtimeDraft {
          ModelLogo(provider: ModelBrand.provider(draft.model, configuration), size: 20)
          Text(model.runtimeLabel).lineLimit(1).layoutPriority(1)
          Text(configuration.effortLabel(draft.effort, model: draft.model)).lineLimit(1)
            .foregroundStyle(.secondary)
          if configuration.isUltrafast(draft.model) {
            Image(systemName: "bolt.fill").font(.system(size: 10))
              .foregroundStyle(QMTheme.ultrafast)
          } else if draft.fast {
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

struct MentionSend {
  let steer: Bool
  let declined: [Approval]
  let people: [ChatMember]
}

@MainActor @Observable
final class ComposerModel {
  private(set) var alwaysSteer = false
  private var nextPrompt: (key: String, text: String?)?

  func loadSteerPreference(_ client: APIClient) async {
    struct Preference: Decodable { let value: Bool? }
    do {
      let preference: Preference = try await client.fetch(
        "api/ui-state", query: [.init(name: "key", value: "always-steer")])
      alwaysSteer = preference.value == true
    } catch {
      Log.background.failure("Loading the steer preference", error)
    }
  }

  static func nextPromptKey(_ chat: ChatModel) -> String? {
    guard chat.conversation.canReply, chat.conversation.localOnly != true,
      chat.activeRunID == nil, !chat.deciding, chat.approvals.isEmpty,
      let last = chat.messages.last, last.role == "assistant"
    else { return nil }
    return last.runID ?? last.id
  }

  func suggestedPrompt(_ chat: ChatModel) -> String? {
    guard chat.attachments.isEmpty, let nextPrompt, nextPrompt.key == Self.nextPromptKey(chat)
    else { return nil }
    return nextPrompt.text
  }

  func suggestNextPrompt(_ chat: ChatModel) async {
    guard let key = Self.nextPromptKey(chat), nextPrompt?.key != key else { return }
    do {
      struct Suggestion: Decodable { let suggestion: String? }
      let out: Suggestion = try await chat.client.fetch(
        "api/sessions/\(chat.conversation.id)/next-prompt", body: [:])
      nextPrompt = (key, out.suggestion)
    } catch {
      guard !Task.isCancelled else { return }
      nextPrompt = (key, nil)
      Log.background.failure("Next prompt suggestion", error)
    }
  }
}
