import AppIntents
import Foundation

/// Starts a new personal conversation from outside the app (Action Button, Siri, Shortcuts)
/// and returns as soon as QM accepts the turn. The work continues on the server.
enum QuickTask {
  struct Sent: Equatable {
    let conversationID: String
    let runID: String?
  }

  @MainActor
  static func send(
    _ text: String, client: APIClient, idempotencyKey: String = UUID().uuidString.lowercased(),
    timezone: String = TimeZone.current.identifier
  ) async throws -> Sent {
    let task = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !task.isEmpty else { throw QMError.rejected("Say or type a task for QM.") }
    let me: Identity = try await client.fetch("me")
    let conversation = Conversation.draft(user: me.user)
    let body: [String: Any] = [
      "text": task, "idempotencyKey": idempotencyKey, "threadRef": conversation.threadRef,
      "scopeId": conversation.scopeId, "timezone": timezone, "midTurn": "queue",
      "attachments": [[String: Any]](),
    ]
    let result: Submission = try await client.fetch("api/turn", body: body)
    if let failure = result.failure { throw QMError.message(failure) }
    if result.runId == nil, result.status == "pending_approval" {
      throw QMError.rejected(result.reason ?? "QM is waiting on an approval in the app.")
    }
    guard result.runId != nil || result.isTerminalResult else {
      throw QMError.message("QM did not confirm the task. Try again.")
    }
    return Sent(conversationID: conversation.id, runID: result.runId)
  }

  @MainActor
  static func workspaceClient(defaults: UserDefaults = .standard) -> APIClient? {
    let raw =
      defaults.string(forKey: "workspaceOrigin")
      ?? (Bundle.main.object(forInfoDictionaryKey: "QMBaseURL") as? String ?? "")
    return AppModel.workspaceURL(raw).map { APIClient(baseURL: $0) }
  }
}

struct QuickTaskFailure: Error, CustomLocalizedStringResourceConvertible {
  let message: String
  var localizedStringResource: LocalizedStringResource { "\(message)" }
}

struct SendTaskToQMIntent: AppIntent {
  static let title: LocalizedStringResource = "Send a Task to QM"
  static let description = IntentDescription(
    "Starts a new QM conversation with your task. QM works on it in the background.")
  static let openAppWhenRun = false
  static let authenticationPolicy = IntentAuthenticationPolicy.requiresAuthentication

  @Parameter(
    title: "Task", inputOptions: String.IntentInputOptions(multiline: true),
    requestValueDialog: IntentDialog("What should QM do?"))
  var task: String

  @MainActor
  func perform() async throws -> some IntentResult & ProvidesDialog {
    guard let client = QuickTask.workspaceClient(), client.hasSession else {
      throw QuickTaskFailure(message: "Open QM and sign in first.")
    }
    do {
      _ = try await QuickTask.send(task, client: client)
    } catch {
      throw QuickTaskFailure(message: error.localizedDescription)
    }
    return .result(dialog: "Sent. QM is on it.")
  }
}

struct QMShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: SendTaskToQMIntent(),
      phrases: [
        "Send a task to \(.applicationName)",
        "Give \(.applicationName) a task",
        "New \(.applicationName) task",
      ],
      shortTitle: "Send Task",
      systemImageName: "paperplane")
  }
}
