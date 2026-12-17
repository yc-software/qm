import SwiftUI

@MainActor @Observable
final class ApprovalGrantsModel {
  struct Grant: Codable, Identifiable {
    let id: String
    let covers: String
    let scope: String
    let createdAt: Double
    let sessionId: String?
  }
  struct Listing: Codable {
    var grants: [Grant]
    let sessions: [NativeActivityValue]
  }
  private struct Revoked: Decodable {}

  let client: APIClient
  private var listing: Listing? { didSet { labels = NativeTranscript.shared.grants(listing) } }
  private var labels = NativeTranscript.shared.grants(nil)
  var revoking = Set<String>()
  var error: String?

  init(client: APIClient) { self.client = client }

  func load() async {
    do {
      listing = try await client.fetch("api/approval-grants")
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
      listing?.grants.removeAll { $0.id == grant.id }
      error = nil
    } catch {
      self.error = "Could not revoke that approval: \(error.localizedDescription)"
    }
  }

  var shown: [(grant: Grant, lasts: String)] {
    let grants = Dictionary(
      (listing?.grants ?? []).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    return (labels?.grants ?? []).compactMap { row in
      grants[row.id].map { ($0, row.lasts) }
    }
  }

  var summary: String { error ?? labels?.summary ?? "" }
}

struct NativeApprovalGrantsView: View {
  @State var model: ApprovalGrantsModel

  var body: some View {
    QMForm {
      Section {
        ForEach(model.shown, id: \.grant.id) { grant, lasts in
          HStack {
            VStack(alignment: .leading, spacing: 4) {
              Text(grant.covers)
              Text(lasts).font(.caption).foregroundStyle(.secondary)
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
