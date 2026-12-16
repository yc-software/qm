import SwiftUI

struct NativeApprovalCard: View {
  let approval: Approval
  let disabled: Bool
  let decide: @MainActor (_ approved: Bool, _ scope: String) async -> Void
  @State private var confirming = false
  @State private var submitting: Bool?

  private var command: some View {
    Text(approval.command).font(.system(.footnote, design: .monospaced)).textSelection(.enabled)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Label(
        approval.isCredential ? "Credential request" : "Approval needed",
        systemImage: approval.isCredential ? "key.fill" : "hand.raised.fill"
      ).font(.headline).fixedSize(horizontal: false, vertical: true)
      if let summary = approval.summary ?? approval.purpose ?? approval.reason {
        Text(summary).fixedSize(horizontal: false, vertical: true)
      }
      ViewThatFits(in: .vertical) {
        command
        command.lineLimit(2).fixedSize(horizontal: false, vertical: true).hidden()
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .overlay { ScrollView { command.frame(maxWidth: .infinity, alignment: .leading) } }
      }
      HStack {
        Button(role: .destructive) {
          submit(false)
        } label: {
          NativeActionLabel(title: "Deny", busyTitle: "Denying…", busy: submitting == false)
        }
        .foregroundStyle(.red)
        Spacer()
        Button {
          confirming = true
        } label: {
          NativeActionLabel(
            title: "Approve once", busyTitle: "Approving…", busy: submitting == true)
        }.primaryConnectionAction()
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
