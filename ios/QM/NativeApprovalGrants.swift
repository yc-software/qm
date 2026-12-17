import SwiftUI

@MainActor @Observable
final class ApprovalGrantsModel {
  struct Grant: Decodable, Identifiable {
    let id: String
    let covers: String
    let scope: String
    let createdAt: Double
    let sessionId: String?
  }
  struct Chat: Decodable {
    let id: String
    let title: String?
    let channelName: String?
  }
  private struct Listing: Decodable {
    let grants: [Grant]
    let sessions: [Chat]
  }
  private struct Revoked: Decodable {}

  let client: APIClient
  var grants: [Grant]?
  var chats: [String: Chat] = [:]
  var revoking = Set<String>()
  var error: String?

  init(client: APIClient) { self.client = client }

  func load() async {
    do {
      let listing: Listing = try await client.fetch("api/approval-grants")
      chats = Dictionary(listing.sessions.map { ($0.id, $0) }) { first, _ in first }
      grants = listing.grants.sorted { $0.createdAt > $1.createdAt }
      error = nil
    } catch {
      self.error = "Could not load your standing approvals: \(error.localizedDescription)"
    }
  }

  func revoke(_ grant: Grant) async {
    revoking.insert(grant.id)
    defer { revoking.remove(grant.id) }
    do {
      let _: Revoked = try await client.fetch(
        "api/approval-grants/\(grant.id.apiComponent)", method: "DELETE")
      grants?.removeAll { $0.id == grant.id }
      error = nil
    } catch {
      self.error = "Could not revoke that approval: \(error.localizedDescription)"
    }
  }

  func lasts(_ grant: Grant) -> String {
    let since = "since " + Date(timeIntervalSince1970: grant.createdAt / 1000).formatted()
    guard grant.scope == "session", let id = grant.sessionId else {
      return "Always, in every session · \(since)"
    }
    let chat = chats[id]
    let title = chat?.title ?? chat?.channelName.map { "#\($0)" } ?? "a chat"
    return "Only in \(title) · \(since)"
  }

  var summary: String {
    if let error { return error }
    guard let grants else { return "Loading…" }
    return grants.isEmpty
      ? "Nothing runs without asking. Choose “This session” or “Always” on an approval card to add one."
      : "These run without asking. Revoke one and QM asks again."
  }
}

struct NativeApprovalGrantsView: View {
  @State var model: ApprovalGrantsModel

  var body: some View {
    QMForm {
      Section {
        ForEach(model.grants ?? []) { grant in
          HStack {
            VStack(alignment: .leading, spacing: 4) {
              Text(grant.covers)
              Text(model.lasts(grant)).font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            Button("Revoke") { Task { await model.revoke(grant) } }
              .disabled(model.revoking.contains(grant.id))
          }
        }
      } footer: {
        Text(model.summary).foregroundStyle(model.error == nil ? Color.secondary : Color.red)
      }
    }
    .navigationTitle("Standing approvals")
    .scrollContentBackground(.hidden).background(QMTheme.paper)
    .task { await model.load() }
    .refreshable { await model.load() }
  }
}
