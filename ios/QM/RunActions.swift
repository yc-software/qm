import Foundation

extension APIClient {
  func decide(
    _ approval: Approval, approved: Bool, scope: String, also: [String] = []
  ) async throws -> Submission? {
    if let askID = approval.credentialAskID {
      let status = try await decideCredentialAsk(
        askID, decision: approved ? (scope == "once" ? "once" : "standing") : "deny")
      guard ["approved", "declined", "expired"].contains(status) else {
        throw QMError.message("The credential request is still pending. Try again.")
      }
      return nil
    }
    var body: [String: Any] = [
      "approved": approved, "scope": scope,
      "idempotencyKey": "ios-approval-\(approval.requestId)-\(approved)-\(scope)",
    ]
    if !also.isEmpty { body["also"] = also }
    let response: Submission = try await fetch("api/approvals/\(approval.requestId)", body: body)
    guard response.runId != nil || response.isTerminalResult || response.status == "queued" else {
      throw QMError.message(response.reason ?? "Could not confirm approval. Retry this decision.")
    }
    return response
  }

  func stop(_ runID: String, threadRef: String) async throws {
    struct Signal: Decodable { let reason: String? }
    let signal: Signal = try await fetch(
      "api/runs/\(runID)/signal", body: ["kind": "abort", "threadRef": threadRef],
      accepting: [409])
    if let reason = signal.reason, reason != "terminal" {
      throw QMError.message("QM could not stop this response (\(reason)).")
    }
  }
}
