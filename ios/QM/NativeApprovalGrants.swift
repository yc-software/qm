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
  private var listing: Listing?
  private var labels: NativeTranscript.Grants?
  var revoking = Set<String>()
  var error: String?

  init(client: APIClient) {
    self.client = client
    relabel()
  }

  private func relabel() {
    do {
      labels = try NativeTranscript.shared.display(
        NativeTranscript.Grants.self, "grants", for: listing)
    } catch {
      self.error = error.localizedDescription
    }
  }

  func load() async {
    do {
      listing = try await client.fetch("api/approval-grants")
      error = nil
    } catch {
      self.error = "Could not load your standing approvals: \(error.localizedDescription)"
    }
    relabel()
  }

  func revoke(_ id: String) async {
    revoking.insert(id)
    defer { revoking.remove(id) }
    do {
      let _: Revoked = try await client.fetch(
        "api/approval-grants/\(id.apiComponent)", method: "DELETE")
      listing?.grants.removeAll { $0.id == id }
      error = nil
    } catch {
      self.error = "Could not revoke that approval: \(error.localizedDescription)"
    }
    relabel()
  }

  var grants: [NativeTranscript.Grants.Grant] { labels?.grants ?? [] }
  var summary: String { error ?? labels?.summary ?? "" }
}

struct NativeApprovalGrantsView: View {
  @State var model: ApprovalGrantsModel

  var body: some View {
    QMForm {
      Section {
        ForEach(model.grants) { grant in
          HStack {
            VStack(alignment: .leading, spacing: 4) {
              Text(grant.covers)
              Text(grant.lasts).font(.caption).foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            Button("Revoke") { Task { await model.revoke(grant.id) } }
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
