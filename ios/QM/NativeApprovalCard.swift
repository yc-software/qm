import SwiftUI

extension APIClient {
  func decide(_ approval: Approval, approved: Bool, scope: String) async throws -> Submission? {
    if let askID = approval.credentialAskID {
      let status = try await decideCredentialAsk(
        askID, decision: approved ? (scope == "once" ? "once" : "standing") : "deny")
      guard ["approved", "declined", "expired"].contains(status) else {
        throw QMError.message("The credential request is still pending. Try again.")
      }
      return nil
    }
    let response: Submission = try await fetch(
      "api/approvals/\(approval.requestId)",
      body: [
        "approved": approved, "scope": scope,
        "idempotencyKey": "ios-approval-\(approval.requestId)-\(approved)-\(scope)",
      ])
    guard response.runId != nil || response.isTerminalResult else {
      throw QMError.message(response.reason ?? "Could not confirm approval. Retry this decision.")
    }
    return response
  }
}

struct NativeApprovalCard: View {
  let approval: Approval
  let disabled: Bool
  let decide: @MainActor (_ approved: Bool, _ scope: String) async -> Void
  @State private var confirming = false
  @State private var submitting: Bool?

  var body: some View {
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
          submit(false)
        } label: {
          NativeActionLabel(title: "Deny", busyTitle: "Denying…", busy: submitting == false)
        }
        Spacer()
        Button {
          confirming = true
        } label: {
          NativeActionLabel(
            title: "Approve once", busyTitle: "Approving…", busy: submitting == true)
        }.buttonStyle(.borderedProminent)
      }.disabled(disabled || submitting != nil)
    }
    .padding().background(.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 16))
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("approval-\(approval.id)")
    .confirmationDialog(
      approval.isCredential ? "Share this credential?" : "Allow this action?",
      isPresented: $confirming
    ) {
      Button("Approve once") { submit(true) }
      if approval.grantModes?.session == true {
        Button("Allow for this session") { submit(true, scope: "session") }
      }
      if approval.grantModes?.always == true {
        Button(
          approval.isCredential ? "Always allow this credential" : "Always allow matching actions"
        ) {
          submit(true, scope: "always")
        }
      }
    } message: {
      Text(approval.command)
    }
  }

  private func submit(_ approved: Bool, scope: String = "once") {
    guard submitting == nil else { return }
    submitting = approved
    Task {
      await decide(approved, scope)
      submitting = nil
    }
  }
}
