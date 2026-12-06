import SwiftUI

struct NativeInboxDraft: Codable, Equatable {
  let text: String
  let to: String
  let cc: String
  let subject: String
  let proposalAt: Double?
}

struct NativeInboxItem: Decodable, Identifiable {
  struct ThreadMessage: Decodable, Identifiable {
    let id: String
    let role: String
    let text: String
    let at: Double
  }
  struct Draft: Decodable {
    let to: [String]?
    let cc: [String]?
    let subject: String?
    let body: String?
  }
  struct Proposal: Decodable {
    let data: Draft
    let by: String
    let at: Double
    let sessionId: String?
  }
  struct Payload: Decodable {
    struct Gmail: Decodable {
      let to: [String]?
      let cc: [String]?
      let subject: String?
    }
    let gmail: Gmail?
    struct Context: Decodable {
      let author: String
      let at: Double?
      let text: String
      let images: [String]?
    }
    let title: String?
    let from: String?
    let fromDetail: String?
    let snippet: String?
    let source: String?
    let externalUrl: String?
    let context: [Context]?
    let sentChat: Bool?
    let images: [String]?

    func readable(_ text: String) -> String {
      source == "slack" ? SlackText.plain(text) : text
    }
  }
  struct Triage: Decodable {
    let priority: String?
    let groupId: String?
  }
  static let priorities = ["urgent", "high", "normal", "low"]
  let id: String
  let loopId: String
  let state: String
  let summary: String?
  let parkedReason: String?
  let source: String?
  let sourcePayload: Payload
  let sourceAt: Double?
  let proposal: Proposal?
  let thread: [ThreadMessage]
  let actionKind: String?
  let actionResult: String?
  let updatedAt: Double
  let triage: Triage?
  var title: String { sourcePayload.title ?? summary ?? "Review item" }
  var kind: String { source ?? sourcePayload.source ?? "generic" }
  var canReply: Bool { ["gmail", "slack"].contains(kind) }
  var handled: Bool { state == "actioned" || state == "dismissed" }
  var priority: String { triage?.priority ?? "normal" }
  var canReopen: Bool { state == "dismissed" }
  var leadsGroup: Bool { !handled && triage?.groupId == id }
}
struct NativeInboxDetail: Decodable {
  let item: NativeInboxItem
  let outputs: [NativeLoopOutput]?
}

@MainActor @Observable
final class InboxDetailModel {
  let client: APIClient
  var item: NativeInboxItem
  var outputs: [NativeLoopOutput] = []
  var busy = false
  var loaded = false
  var error: String?
  var text = ""
  var to = ""
  var cc = ""
  var subject = ""
  var followup = ""
  var proposalAt: Double?
  private let loader = LoadGuard()
  let drafts: DraftStore
  var loading: Bool { loader.loading }
  private var restored = false
  var draft: NativeInboxDraft {
    .init(text: text, to: to, cc: cc, subject: subject, proposalAt: proposalAt)
  }
  private var savedText = ""
  private var savedTo = ""
  private var savedCC = ""
  private var savedSubject = ""
  var dirty: Bool { text != savedText || to != savedTo || cc != savedCC || subject != savedSubject }
  var path: String { "api/loops/\(item.loopId.apiComponent)/items/\(item.id.apiComponent)" }
  var canPrioritize: Bool {
    !item.handled && item.triage?.priority != nil
  }
  var canUngroup: Bool { !item.handled && item.triage?.groupId != nil }
  init(client: APIClient, user: String, item: NativeInboxItem) {
    self.client = client
    self.item = item
    drafts = DraftStore(
      account: client.baseURL.absoluteString + user,
      thread: "native-inbox:\(item.loopId):\(item.id)")
  }
  func persistDraft() {
    guard loaded, restored else { return }
    do { try drafts.write(.init(text: followup, inbox: dirty ? draft : nil)) } catch {
      self.error = "Couldn’t preserve your draft: \(error.localizedDescription)"
    }
  }
  func discardDraft() async {
    do { try drafts.write(.init(text: followup)) } catch {
      self.error = error.localizedDescription
      return
    }
    text = savedText
    to = savedTo
    cc = savedCC
    subject = savedSubject
    await load()
  }
  func load(refreshSource: Bool = false) async {
    guard !busy, !dirty else { return }
    await loader.run {
      try await client.fetch(
        path, query: refreshSource ? [.init(name: "refreshSource", value: "1")] : [])
        as NativeInboxDetail
    } apply: { result in
      guard !dirty else { return }
      accept(result)
      if !restored {
        let record = drafts.read()
        followup = record.text
        if let saved = record.inbox {
          text = saved.text
          to = saved.to
          cc = saved.cc
          subject = saved.subject
          proposalAt = saved.proposalAt
        }
        restored = true
      }
      error = nil
    } failed: {
      error = $0.localizedDescription
    }
  }
  func accept(_ result: NativeInboxDetail) {
    item = result.item
    outputs = result.outputs ?? outputs
    loaded = true
    text = item.proposal?.data.body ?? ""
    to = (item.proposal?.data.to ?? item.sourcePayload.gmail?.to ?? []).joined(separator: ", ")
    cc = (item.proposal?.data.cc ?? item.sourcePayload.gmail?.cc ?? []).joined(separator: ", ")
    subject = item.proposal?.data.subject ?? item.sourcePayload.gmail?.subject ?? ""
    savedText = text
    savedTo = to
    savedCC = cc
    savedSubject = subject
    proposalAt = item.proposal?.at
  }
  func requestDraft() async -> Bool {
    await action(
      "followup", message: "Please draft a reply to this item for my review. Do not send it.")
  }
  func archive() async -> Bool {
    await action("dismiss", args: item.leadsGroup ? ["group": true] : [:])
  }
  func ungroup() async -> Bool {
    guard canUngroup else { return false }
    return await action("ungroup")
  }
  func reopen() async -> Bool {
    guard item.canReopen else { return false }
    return await action("reopen")
  }
  func action(_ kind: String, args: [String: Any] = [:], message: String? = nil) async -> Bool {
    guard loaded, !busy else { return false }
    busy = true
    loader.cancel()
    defer { busy = false }
    do {
      var body: [String: Any] = ["kind": kind]
      var args = args
      if kind == "send" || kind == "edit" {
        args["proposal"] = [
          "body": text,
          "to": to.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? [] : [to.trimmingCharacters(in: .whitespacesAndNewlines)],
          "cc": cc.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? [] : [cc.trimmingCharacters(in: .whitespacesAndNewlines)], "subject": subject,
        ]
        if let proposalAt { args["expectedProposalAt"] = proposalAt }
      }
      if !args.isEmpty { body["args"] = args }
      if let message { body = ["message": message] }
      accept(try await client.fetch(path + (message == nil ? "/action" : "/followup"), body: body))
      error = nil
      persistDraft()
      return true
    } catch {
      self.error = error.localizedDescription
      return false
    }
  }
  func decide(_ output: NativeLoopOutput, decision: String, note: String) async {
    guard !busy else { return }
    busy = true
    loader.cancel()
    defer { busy = false }
    do {
      let _: MutationReceipt = try await client.fetch(
        "api/loops/\(item.loopId.apiComponent)/outputs/\(output.id.apiComponent)/decide",
        body: ["decision": decision, "note": note])
      let result: NativeInboxDetail = try await client.fetch(path)
      accept(result)
      error = nil
    } catch { self.error = error.localizedDescription }
  }
}

struct NativeInboxItemView: View {
  let user: String
  @State private var model: InboxDetailModel
  @Environment(\.scenePhase) private var phase
  @Environment(\.dismiss) private var dismiss
  @State private var sending = false
  @State private var discarding = false
  @State private var output: NativeLoopOutput?
  @State private var note = ""
  @State private var decision = "ship"
  @State private var refreshing = false
  init(client: APIClient, user: String, original: NativeInboxItem) {
    self.user = user
    _model = State(initialValue: InboxDetailModel(client: client, user: user, item: original))
  }
  var body: some View {
    QMForm {
      summarySection
      if !model.loaded && model.loading && model.error == nil {
        NativeParagraphLoading(label: "Loading item")
      }
      contextSection
      draftSection
      proposedActionsSection
      threadSection
      if let error = model.error {
        Text(error).foregroundStyle(.red)
        Text("Your unsaved draft is still here.").font(.caption)
      }
      Button("Refresh item") { Task { await refresh() } }.disabled(model.dirty)
      if model.dirty {
        Button("Discard local edits and load latest", role: .destructive) { discarding = true }
      }
    }
    .disabled(model.busy).navigationTitle("Inbox item").navigationBarTitleDisplayMode(.inline)
    .modifier(
      NativeCollectionRefresh(
        active: refreshing && model.loading && (model.loaded || model.error != nil),
        label: "Refreshing item")
    )
    .task(id: phase == .active) {
      guard phase == .active else { return }
      while !Task.isCancelled {
        await model.load()
        do { try await Task.sleep(for: .seconds(10)) } catch { return }
      }
    }.refreshable { await refresh() }
    .onChange(of: model.followup) { model.persistDraft() }
    .onChange(of: phase) { if phase != .active { model.persistDraft() } }
    .onChange(of: model.draft) { model.persistDraft() }
    .onDisappear { model.persistDraft() }
    .confirmationDialog("Discard your local edits?", isPresented: $discarding) {
      Button("Discard and reload", role: .destructive) {
        Task {
          refreshing = true
          defer { refreshing = false }
          await model.discardDraft()
        }
      }
    }
    .confirmationDialog("Send this reply?", isPresented: $sending) {
      Button("Send reply") {
        Task {
          if model.dirty, !(await model.action("edit")) { return }
          _ = await model.action("send")
        }
      }
    } message: {
      Text(
        model.item.kind == "gmail"
          ? "Send to \(model.to)\(model.cc.isEmpty ? "" : ", cc: \(model.cc)")."
          : "Post this reply to the original Slack conversation.")
    }
    .sheet(item: $output) { candidate in
      reviewSheet(candidate)
    }
  }

  private func refresh() async {
    refreshing = true
    defer { refreshing = false }
    await model.load(refreshSource: true)
  }

  private var summarySection: some View {
    Section {
      Text(model.item.title).font(.headline)
      if let from = model.item.sourcePayload.from { Text(from) }
      if let detail = model.item.sourcePayload.fromDetail { Text(detail).font(.caption) }
      if let summary = model.item.summary { Text(summary) }
      if let reason = model.item.parkedReason { Text(reason).foregroundStyle(QMTheme.warning) }
      if let raw = model.item.sourcePayload.externalUrl,
        let url = NativeModelConnection.httpsURL(raw)
      {
        Link("Open original", destination: url)
      }
      if model.item.sourcePayload.sentChat == true && model.item.handled {
        Button("Draft a follow-up reply") { Task { _ = await model.action("reply") } }.disabled(
          !model.loaded || model.dirty)
      }
      if model.canPrioritize {
        Picker(
          "Priority",
          selection: Binding(
            get: { model.item.priority },
            set: { value in
              Task { _ = await model.action("prioritize", args: ["priority": value]) }
            })
        ) {
          ForEach(NativeInboxItem.priorities, id: \.self) { Text($0.capitalized).tag($0) }
        }.disabled(!model.loaded || model.dirty)
      }
      if model.item.canReopen {
        Button("Reopen") { Task { _ = await model.reopen() } }.disabled(
          !model.loaded || model.dirty)
      } else if !model.item.handled {
        Button(model.item.leadsGroup ? "Archive group" : "Archive") {
          Task { if await model.archive() { dismiss() } }
        }.disabled(!model.loaded || model.dirty)
      }
      if model.canUngroup {
        Button("Remove from group") { Task { _ = await model.ungroup() } }.disabled(
          !model.loaded || model.dirty)
      }
    }
  }

  private var contextSection: some View {
    Section("Context") {
      ForEach(Array((model.item.sourcePayload.context ?? []).enumerated()), id: \.offset) {
        index, message in
        VStack(alignment: .leading, spacing: 6) {
          Text(message.author).font(.caption.bold())
          Text(model.item.sourcePayload.readable(message.text)).textSelection(.enabled)
          ForEach(Array((message.images ?? []).indices), id: \.self) { image in
            NativeInboxImage(client: model.client, path: model.path, context: index, index: image)
          }
        }
      }
      ForEach(Array((model.item.sourcePayload.images ?? []).indices), id: \.self) { image in
        NativeInboxImage(client: model.client, path: model.path, context: -1, index: image)
      }
      if let snippet = model.item.sourcePayload.snippet,
        model.item.sourcePayload.context?.isEmpty != false
      {
        Text(model.item.sourcePayload.readable(snippet)).textSelection(.enabled)
      }
    }
  }

  @ViewBuilder
  private var draftSection: some View {
    if model.item.canReply && !model.item.handled && model.loaded {
      Section("Draft reply") {
        if model.item.kind == "gmail" {
          TextField("To", text: $model.to).textInputAutocapitalization(.never)
            .autocorrectionDisabled()
          TextField("Cc", text: $model.cc).textInputAutocapitalization(.never)
            .autocorrectionDisabled()
          TextField("Subject", text: $model.subject)
        }
        TextEditor(text: $model.text).frame(minHeight: 150)
        Button("Save draft") { Task { _ = await model.action("edit") } }.disabled(!model.dirty)
        Button("Send reply", systemImage: "paperplane") { sending = true }.disabled(
          model.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        if model.item.proposal == nil {
          Button("Ask QM to draft a reply") { Task { _ = await model.requestDraft() } }.disabled(
            model.dirty)
        }
      }
    }
  }

  @ViewBuilder
  private var proposedActionsSection: some View {
    if !model.outputs.isEmpty {
      Section("Proposed actions") {
        ForEach(model.outputs) { candidate in
          VStack(alignment: .leading, spacing: 8) {
            Text(candidate.title).font(.headline)
            if let summary = candidate.summary { Text(summary) }
            Text(candidate.state).font(.caption)
            if candidate.reviewable {
              Button("Review action") {
                output = candidate
                note = ""
                decision = "ship"
              }.disabled(model.dirty)
            }
          }
        }
      }
    }
  }

  private var threadSection: some View {
    Section("Conversation with QM") {
      ForEach(model.item.thread) { message in
        VStack(alignment: .leading, spacing: 6) {
          Text(message.role == "human" ? "You" : "QM").font(.caption.bold())
          Text(message.text).textSelection(.enabled)
        }
      }
      TextField("Ask QM about this item", text: $model.followup, axis: .vertical).disabled(
        !model.loaded)
      Button("Ask QM") {
        Task {
          if await model.action(
            "followup", message: model.followup.trimmingCharacters(in: .whitespacesAndNewlines))
          {
            model.followup = ""
            model.persistDraft()
          }
        }
      }.disabled(
        model.followup.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || model.dirty
          || !model.loaded)
      if let session = model.item.proposal?.sessionId {
        NavigationLink("Open worklog") {
          NativeConversationDestination(client: model.client, user: user, sessionID: session)
        }
      }
    }
  }

  private func reviewSheet(_ candidate: NativeLoopOutput) -> some View {
    NavigationStack {
      QMForm {
        Text(candidate.title).font(.headline)
        if let summary = candidate.summary { Text(summary) }
        LabeledContent("Action", value: candidate.shipAction)
        Picker("Decision", selection: $decision) {
          Text(candidate.approveLabel).tag("ship")
          Text("Request changes").tag("return")
        }
        TextField("Review note", text: $note, axis: .vertical)
        if let error = model.error { Text(error).foregroundStyle(.red) }
      }
      .disabled(model.busy).navigationTitle("Review action")
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { output = nil }.disabled(model.busy)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button {
            Task {
              await model.decide(candidate, decision: decision, note: note)
              if model.error == nil { output = nil }
            }
          } label: {
            NativeActionLabel(
              title: decision == "ship" ? "Approve" : "Return",
              busyTitle: decision == "ship" ? "Approving…" : "Returning…", busy: model.busy,
              compact: true)
          }.disabled(
            model.busy
              || (decision == "return"
                && note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          )
        }
      }.interactiveDismissDisabled(model.busy)
    }
  }
}

struct NativeInboxImage: View {
  let client: APIClient
  let path: String
  let context: Int
  let index: Int
  @State private var image: CGImage?
  @State private var error: String?
  @State private var retry = UUID()
  var body: some View {
    Group {
      if let image {
        Image(decorative: image, scale: 1).resizable().scaledToFit().frame(maxHeight: 300)
          .accessibilityLabel("Attached image")
      } else if let error {
        VStack {
          Text(error).font(.caption)
          Button("Retry image") { retry = UUID() }
        }
      } else {
        ProgressView("Loading image")
      }
    }.task(id: retry) {
      do {
        let data = try await client.imageData(
          path + "/image",
          query: [
            .init(name: "ctx", value: String(context)), .init(name: "i", value: String(index)),
          ])
        try Task.checkCancellation()
        image = try MarkdownImageResource.thumbnail(data, maximumPixels: 1600)
        error = nil
      } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }
  }
}
