import SwiftUI

struct NativeWebhook: Decodable, Identifiable {
  struct Verification: Decodable {
    let scheme: String
    let secret: String?
  }
  struct Filter: Decodable, Hashable {
    let path: String
    let values: [String]
    enum CodingKeys: String, CodingKey {
      case path
      case values = "in"
    }
  }
  let id: String
  let ownerScopeId: String?
  let title: String?
  let action: String
  let verification: Verification
  let filters: [Filter]?
  let enabled: Bool
  let createdAt: Double
  let lastFiredAt: Double?
  let lastError: String?
  let lastDeliveryId: String?
  let url: String?
  var displayTitle: String {
    if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
      return title
    }
    let snippet = action.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    if snippet.isEmpty { return "(no action)" }
    return snippet.count > 48 ? "\(snippet.prefix(47))…" : snippet
  }
  var schemeLabel: String {
    WebhooksModel.verificationSchemes.first { $0.id == verification.scheme }?.label
      ?? verification.scheme
  }
  var filterText: String {
    (filters ?? []).map { filter in
      func plain(_ text: String, _ forbidden: [Character]) -> Bool {
        !text.isEmpty && text == text.trimmingCharacters(in: .whitespaces)
          && !text.hasPrefix("{") && !text.contains { forbidden.contains($0) }
      }
      if plain(filter.path, [":", "\n"]) && filter.values.allSatisfy({ plain($0, [",", "\n"]) }) {
        return "\(filter.path): \(filter.values.joined(separator: ", "))"
      }
      let data = try? JSONSerialization.data(
        withJSONObject: ["path": filter.path, "in": filter.values], options: [.sortedKeys])
      return data.map { String(decoding: $0, as: UTF8.self) } ?? ""
    }.joined(separator: "\n")
  }
}
struct NativeWebhookList: Decodable { let webhooks: [NativeWebhook] }
struct NativeWebhookCreated: Decodable {
  let webhook: NativeWebhook
  let url: String
}
struct NativeWebhookEvent: Decodable {
  let receivedAt: Double
  let payload: String
  let sessionId: String?
}
struct NativeWebhookEvents: Decodable { let events: [NativeWebhookEvent] }

struct NativeWebhookScheme: Identifiable {
  let id: String
  let label: String
  let guidance: String
}

@MainActor @Observable
final class WebhooksModel {
  nonisolated static let verificationSchemes = [
    NativeWebhookScheme(
      id: "hmac-sha256", label: "Generic HMAC-SHA256",
      guidance: "Send the digest in X-Signature as hex or sha256=<hex>."),
    NativeWebhookScheme(
      id: "github", label: "GitHub",
      guidance:
        "Use this URL as the payload URL and the signing secret as GitHub's webhook secret."),
    NativeWebhookScheme(
      id: "slack", label: "Slack",
      guidance:
        "Use the Slack app signing secret. Requests older than five minutes are rejected."),
    NativeWebhookScheme(
      id: "stripe", label: "Stripe",
      guidance: "Use the endpoint signing secret shown by Stripe for this destination."),
    NativeWebhookScheme(
      id: "linear", label: "Linear",
      guidance:
        "Use the webhook signing secret shown by Linear. Payloads older than one minute are rejected."
    ),
    NativeWebhookScheme(
      id: "token", label: "Token (no signature)",
      guidance:
        "For senders that cannot sign. Send the secret as Authorization: Bearer <secret>, or add ?token=<secret> to the URL when the sender cannot set headers."
    ),
    NativeWebhookScheme(
      id: "standard-webhooks", label: "Standard Webhooks",
      guidance:
        "Use the whsec_ signing secret from the sender. Requests older than five minutes are rejected."
    ),
  ]
  let client: APIClient
  var webhooks: [NativeWebhook] = []
  var loaded = false
  var busy = false
  var error: String?
  private let loader = LoadGuard()
  var loading: Bool { loader.loading }
  init(client: APIClient) { self.client = client }
  func load(afterMutation: Bool = false) async {
    guard !busy || afterMutation else { return }
    await loader.run {
      try await client.fetch("api/webhooks") as NativeWebhookList
    } apply: { result in
      webhooks = result.webhooks
      loaded = true
      error = nil
    } failed: {
      error = $0.localizedDescription
    }
  }
  func setEnabled(_ webhook: NativeWebhook) async {
    guard !busy else { return }
    busy = true
    error = nil
    loader.cancel()
    defer { busy = false }
    do {
      let _: MutationReceipt = try await client.fetch(
        "api/webhooks/\(webhook.id.apiComponent)/\(webhook.enabled ? "disable" : "enable")",
        body: [:])
      await load(afterMutation: true)
    } catch { self.error = error.localizedDescription }
  }
  func update(_ webhook: NativeWebhook, title: String, action: String, filters: String) async
    -> Bool
  {
    guard !busy else { return false }
    busy = true
    error = nil
    loader.cancel()
    defer { busy = false }
    do {
      var patch: [String: Any] = [:]
      if !title.isEmpty && title != webhook.title { patch["title"] = title }
      if action != webhook.action { patch["action"] = action }
      if filters != webhook.filterText { patch["filters"] = try Self.parseFilters(filters) }
      if !patch.isEmpty {
        let _: MutationReceipt = try await client.fetch(
          "api/webhooks/\(webhook.id.apiComponent)/update", body: patch)
        await load(afterMutation: true)
      }
      return true
    } catch {
      self.error = error.localizedDescription
      return false
    }
  }
  func create(title: String, action: String, scheme: String, secret: String, filters: String)
    async -> NativeWebhookCreated?
  {
    guard !busy else { return nil }
    busy = true
    error = nil
    loader.cancel()
    defer { busy = false }
    do {
      var verification = ["scheme": scheme]
      if !secret.isEmpty { verification["secret"] = secret }
      var body: [String: Any] = [
        "action": action, "verification": verification, "filters": try Self.parseFilters(filters),
      ]
      if !title.isEmpty { body["title"] = title }
      let result: NativeWebhookCreated = try await client.fetch("api/webhooks", body: body)
      error = nil
      return result
    } catch {
      self.error = error.localizedDescription
      return nil
    }
  }
  static func parseFilters(_ text: String) throws -> [[String: Any]] {
    try text.split(separator: "\n").compactMap { raw in
      let line = raw.trimmingCharacters(in: .whitespaces)
      if line.isEmpty { return nil }
      if line.hasPrefix("{") {
        let parsed: Any
        do {
          parsed = try JSONSerialization.jsonObject(with: Data(line.utf8))
        } catch {
          throw QMError.message("Invalid filter: \(line). \(error.localizedDescription)")
        }
        guard let object = parsed as? [String: Any],
          let path = object["path"] as? String, !path.isEmpty,
          let values = object["in"] as? [String], !values.isEmpty
        else { throw QMError.message(#"Use {"path": "…", "in": ["…"]} for a JSON filter."#) }
        return ["path": path, "in": values]
      }
      guard let colon = line.firstIndex(of: ":") else {
        throw QMError.message("Use path: value1, value2 for each filter.")
      }
      let path = line[..<colon].trimmingCharacters(in: .whitespaces)
      let values = line[line.index(after: colon)...].split(separator: ",").map {
        $0.trimmingCharacters(in: .whitespaces)
      }.filter { !$0.isEmpty }
      guard !path.isEmpty, !values.isEmpty else {
        throw QMError.message("Every filter needs a path and at least one value.")
      }
      return ["path": path, "in": values]
    }
  }
}

struct NativeWebhooksView: View {
  let user: String
  @State private var model: WebhooksModel
  @State private var query = ""
  @State private var creating = false
  let scope: String?
  init(client: APIClient, user: String, scope: String? = nil) {
    self.user = user
    self.scope = scope
    _model = State(initialValue: WebhooksModel(client: client))
  }
  private var webhooks: [NativeWebhook] {
    model.webhooks
      .filter {
        (scope == nil || $0.ownerScopeId == scope)
          && (query.isEmpty
            || "\($0.title ?? "") \($0.action) \($0.verification.scheme)"
              .localizedCaseInsensitiveContains(query))
      }
      .sorted { $0.createdAt > $1.createdAt }
  }
  var body: some View {
    QMList {
      if let error = model.error { Text(error).foregroundStyle(.red) }
      ForEach(webhooks) { webhook in
        NavigationLink {
          NativeWebhookDetail(model: model, original: webhook, user: user)
        } label: {
          VStack(alignment: .leading, spacing: 6) {
            Text(webhook.displayTitle).font(.headline).lineLimit(2)
            Text(
              ([webhook.schemeLabel, webhook.enabled ? "Enabled" : "Disabled"]
                + (webhook.lastFiredAt.map {
                  [
                    Date(timeIntervalSince1970: $0 / 1000).formatted(
                      .relative(presentation: .named))
                  ]
                } ?? [])).joined(separator: " · ")
            ).font(.caption).foregroundStyle(.secondary)
          }.padding(.vertical, 6)
        }
      }
      if model.loading && !model.loaded && model.error == nil {
        NativeCollectionLoading(label: "Loading webhooks", symbol: "bolt.horizontal")
      } else if webhooks.isEmpty && !query.isEmpty && model.loaded && model.error == nil {
        ContentUnavailableView.search(text: query)
      } else if webhooks.isEmpty && model.loaded && model.error == nil {
        ContentUnavailableView(
          "No webhooks", systemImage: "bolt.horizontal",
          description: Text("Let incoming events trigger work in QM."))
      }
    }
    .navigationTitle("Webhooks").searchable(text: $query)
    .scrollContentBackground(.hidden).background(QMTheme.paper)
    .toolbar { Button("New webhook", systemImage: "plus") { creating = true } }
    .modifier(
      NativeCollectionRefresh(
        active: model.loading && (model.loaded || model.error != nil) && !model.busy,
        label: "Refreshing webhooks")
    )
    .task { await model.load() }.refreshable { await model.load() }
    .sheet(
      isPresented: $creating, onDismiss: { Task { await model.load() } },
      content: {
        NativeWebhookCreation(model: model)
      })
  }
}

struct NativeWebhookDetail: View {
  @Bindable var model: WebhooksModel
  let original: NativeWebhook
  let user: String
  @State private var events: [NativeWebhookEvent] = []
  @State private var eventLoads = 0
  @State private var eventsLoaded = false
  @State private var expandedEvents = Set<Int>()
  @State private var error: String?
  @State private var editing = false
  private var webhook: NativeWebhook { model.webhooks.first { $0.id == original.id } ?? original }
  var body: some View {
    QMList {
      Section("Action") { Text(webhook.action).textSelection(.enabled) }
      Section("Endpoint") {
        if let url = webhook.url {
          Text(url).font(.footnote.monospaced()).textSelection(.enabled)
          ShareLink("Share URL", item: url)
        }
        LabeledContent("Signature", value: webhook.schemeLabel)
        LabeledContent("Status", value: webhook.enabled ? "Enabled" : "Disabled")
        if let last = webhook.lastFiredAt {
          LabeledContent("Last event", value: Date(timeIntervalSince1970: last / 1000).formatted())
        }
        if let delivery = webhook.lastDeliveryId {
          LabeledContent("Last delivery ID", value: delivery).textSelection(.enabled)
        }
        if let error = webhook.lastError { Text(error).foregroundStyle(.red) }
        Button {
          Task { await model.setEnabled(webhook) }
        } label: {
          NativeActionLabel(
            title: webhook.enabled ? "Disable webhook" : "Enable webhook",
            busyTitle: "Updating…", busy: model.busy)
        }.disabled(model.busy)
        if let error = model.error { Text(error).foregroundStyle(.red) }
      }
      if let filters = webhook.filters, !filters.isEmpty {
        Section("Filters") {
          ForEach(filters, id: \.self) { filter in
            LabeledContent(filter.path, value: filter.values.joined(separator: ", "))
          }
        }
      }
      Section {
        if let error { Text(error).foregroundStyle(.red) }
        if eventLoads > 0 && !eventsLoaded && error == nil {
          NativeCollectionLoading(label: "Loading events", rows: 3)
        } else if events.isEmpty && eventsLoaded && error == nil {
          Text("No messages recorded yet.").foregroundStyle(.secondary)
        }
        ForEach(Array(events.enumerated()), id: \.offset) { offset, event in
          NativeDisclosureRow(expanded: expandedEvents.contains(offset)) {
            expandedEvents.formSymmetricDifference([offset])
          } label: {
            Text(Date(timeIntervalSince1970: event.receivedAt / 1000).formatted())
          }
          if expandedEvents.contains(offset) {
            Text(event.payload).font(.footnote.monospaced()).textSelection(.enabled)
            if let id = event.sessionId {
              NavigationLink("Open conversation") {
                NativeConversationDestination(client: model.client, user: user, sessionID: id)
              }
            }
          }
        }
        Button("Refresh events") { Task { await loadEvents() } }
      } header: {
        Text("Message history")
      } footer: {
        Text(
          "Latest 50 accepted events. Payloads show what was passed to QM, capped at 16,000 characters."
        )
      }
    }
    .navigationTitle(webhook.title ?? "Webhook").navigationBarTitleDisplayMode(.inline)
    .toolbar { Button("Edit", systemImage: "pencil") { editing = true } }
    .sheet(isPresented: $editing) { NativeWebhookEditor(model: model, webhook: webhook) }
    .scrollContentBackground(.hidden).background(QMTheme.paper)
    .modifier(
      NativeCollectionRefresh(
        active: (model.loading && !model.busy)
          || (eventLoads > 0 && (eventsLoaded || error != nil)),
        label: "Refreshing webhook")
    )
    .task { await loadEvents() }.refreshable {
      await model.load()
      await loadEvents()
    }
  }
  private func loadEvents() async {
    eventLoads += 1
    defer { eventLoads -= 1 }
    do {
      let result: NativeWebhookEvents = try await model.client.fetch(
        "api/webhooks/\(webhook.id.apiComponent)/events")
      try Task.checkCancellation()
      events = result.events
      eventsLoaded = true
      error = nil
    } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
  }
}

struct NativeWebhookCreation: View {
  @Bindable var model: WebhooksModel
  @Environment(\.dismiss) private var dismiss
  @State private var title = ""
  @State private var action = ""
  @State private var scheme = "hmac-sha256"
  @State private var secret = ""
  @State private var filters = ""
  @State private var created: NativeWebhookCreated?
  @State private var reveal = false
  var body: some View {
    NavigationStack {
      QMForm {
        if let created {
          Section("Webhook created") {
            Text("Copy the signing secret now. It will not be shown again.")
            Text(created.url).font(.footnote.monospaced()).textSelection(.enabled)
            ShareLink("Share URL", item: created.url)
            if let value = created.webhook.verification.secret, value != "***" {
              Button(reveal ? "Hide signing secret" : "Reveal signing secret") { reveal.toggle() }
              if reveal { Text(value).font(.footnote.monospaced()).textSelection(.enabled) }
              Button("Copy signing secret") {
                UIPasteboard.general.setItems(
                  [[UIPasteboard.typeAutomatic: value]],
                  options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(120)])
              }
            }
          }
        } else {
          Section("Instructions") {
            TextField("Title, e.g. GitHub issue triage", text: $title)
            TextEditor(text: $action).frame(minHeight: 140)
            Text("What should QM do when an event arrives?").font(.caption)
          }
          Section("Verification") {
            Picker("Provider", selection: $scheme) {
              ForEach(WebhooksModel.verificationSchemes) {
                NativeServiceLabel(title: $0.label, service: $0.id).tag($0.id)
              }
            }
            SecureField("Signing secret (optional)", text: $secret).textInputAutocapitalization(
              .never
            ).autocorrectionDisabled()
            Text(
              (WebhooksModel.verificationSchemes.first { $0.id == scheme }?.guidance ?? "")
                + " Leave the secret blank to generate one."
            ).font(.caption)
          }
          Section("Filters (optional)") {
            TextEditor(text: $filters).font(.body.monospaced()).frame(minHeight: 100)
              .textInputAutocapitalization(.never).autocorrectionDisabled()
            Text("One filter per line: path: value1, value2").font(.caption)
          }
          if let error = model.error { Text(error).foregroundStyle(.red) }
        }
      }
      .disabled(model.busy).navigationTitle(created == nil ? "New webhook" : "Webhook ready")
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button(created == nil ? "Cancel" : "Done") { dismiss() }.disabled(model.busy)
        }
        if created == nil {
          ToolbarItem(placement: .confirmationAction) {
            Button {
              Task {
                created = await model.create(
                  title: title.trimmingCharacters(in: .whitespacesAndNewlines),
                  action: action.trimmingCharacters(in: .whitespacesAndNewlines), scheme: scheme,
                  secret: secret.trimmingCharacters(in: .whitespacesAndNewlines), filters: filters)
                if created != nil { secret = "" }
              }
            } label: {
              NativeActionLabel(
                title: "Create", busyTitle: "Creating…", busy: model.busy, compact: true)
            }
            .disabled(model.busy || action.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          }
        }
      }.interactiveDismissDisabled(model.busy || created != nil)
    }
  }
}

struct NativeWebhookEditor: View {
  @Bindable var model: WebhooksModel
  let webhook: NativeWebhook
  @Environment(\.dismiss) private var dismiss
  @State private var title: String
  @State private var action: String
  @State private var filters: String
  init(model: WebhooksModel, webhook: NativeWebhook) {
    self.model = model
    self.webhook = webhook
    _title = State(initialValue: webhook.title ?? "")
    _action = State(initialValue: webhook.action)
    _filters = State(initialValue: webhook.filterText)
  }
  private var trimmedAction: String { action.trimmingCharacters(in: .whitespacesAndNewlines) }
  var body: some View {
    NavigationStack {
      QMForm {
        Section("Title") { TextField("GitHub issue triage", text: $title) }
        Section("Action") { TextEditor(text: $action).frame(minHeight: 140) }
        Section {
          TextEditor(text: $filters).font(.body.monospaced()).frame(minHeight: 100)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
        } header: {
          Text("Filters")
        } footer: {
          Text("One per line as path: value1, value2. Leave empty to fire on every event.")
        }
        if let error = model.error { Text(error).foregroundStyle(.red) }
      }
      .disabled(model.busy).navigationTitle("Edit webhook")
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Cancel") { dismiss() }.disabled(model.busy)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button {
            Task {
              if await model.update(
                webhook, title: title.trimmingCharacters(in: .whitespacesAndNewlines),
                action: trimmedAction, filters: filters)
              {
                dismiss()
              }
            }
          } label: {
            NativeActionLabel(title: "Save", busyTitle: "Saving…", busy: model.busy, compact: true)
          }.disabled(model.busy || trimmedAction.isEmpty)
        }
      }.interactiveDismissDisabled(model.busy)
    }
  }
}
