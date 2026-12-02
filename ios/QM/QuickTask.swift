import AppIntents
import Foundation

/// Starts a new personal conversation from outside the app (Action Button, Siri, Shortcuts)
/// and returns as soon as QM accepts the turn. The work continues on the server.
enum QuickTask {
  @MainActor
  static func send(
    _ text: String, client: APIClient, idempotencyKey: String = UUID().uuidString.lowercased(),
    timezone: String = TimeZone.current.identifier
  ) async throws -> Conversation {
    let task = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !task.isEmpty else { throw QMError.rejected("Say or type a task for QM.") }
    let me: Identity = try await client.fetch("me")
    let conversation = Conversation.draft(user: me.user)
    let result: Submission = try await client.fetch(
      "api/turn",
      body: Submission.turnBody(
        text: task, idempotencyKey: idempotencyKey, conversation: conversation,
        timezone: timezone))
    if let failure = result.failure { throw QMError.rejected(failure) }
    try result.requireAccepted()
    return conversation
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
    guard let url = AppModel.savedWorkspaceURL(defaults: .standard) else {
      throw QuickTaskFailure(message: "Open QM and choose a workspace first.")
    }
    let client = APIClient(baseURL: url)
    guard client.hasSession else { throw QuickTaskFailure(message: "Open QM and sign in first.") }
    do {
      _ = try await QuickTask.send(task, client: client)
    } catch {
      Log.background.failure("Sending a task from a shortcut", error)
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
