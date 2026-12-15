import AVFAudio
import AppIntents
import Foundation
import Observation

/// Starts a new personal conversation from outside the app (Action Button, Siri, Shortcuts)
/// and returns as soon as QM accepts the turn. The work continues on the server.
enum QuickTask {
  static let pendingDraftKey = "quickTaskDraftThread"

  static func saveDraft(_ text: String, workspace: URL, user: String) throws -> Conversation {
    let task = try taskText(text)
    let conversation = Conversation.draft(user: user)
    try DraftStore(account: workspace.absoluteString + user, thread: conversation.threadRef)
      .write(.init(text: task, conversation: conversation))
    return conversation
  }

  static func taskText(_ text: String) throws -> String {
    let task = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !task.isEmpty else { throw QMError.rejected("Say or type a task for QM.") }
    return task
  }

  @MainActor
  static func send(
    _ text: String, client: APIClient, idempotencyKey: String = UUID().uuidString.lowercased(),
    timezone: String = TimeZone.current.identifier
  ) async throws -> Conversation {
    let task = try taskText(text)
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
    "Send an already-written task to QM without opening the app.")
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
    guard UserDefaults.standard.string(forKey: AIConsent.key) == url.absoluteString else {
      throw QuickTaskFailure(message: "Open QM and agree to AI data sharing first.")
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

/// Collect text in the system prompt first, then open QM with an editable, unsent draft.
struct TypeTaskToQMIntent: AppIntent {
  static let title: LocalizedStringResource = "Type a Task for QM"
  static let description = IntentDescription("Type a task, then open it as an unsent draft in QM.")
  static let authenticationPolicy = IntentAuthenticationPolicy.requiresAuthentication

  @Parameter(
    title: "Task", inputOptions: String.IntentInputOptions(multiline: true),
    requestValueDialog: IntentDialog("What would you like to draft in QM?"))
  var task: String

  func perform() async throws -> some IntentResult & OpensIntent {
    .result(opensIntent: OpenQuickTaskDraftIntent(task: try QuickTask.taskText(task)))
  }
}

struct OpenQuickTaskDraftIntent: AppIntent {
  static let title: LocalizedStringResource = "Open QM Task Draft"
  static let openAppWhenRun = true
  static let isDiscoverable = false
  static let authenticationPolicy = IntentAuthenticationPolicy.requiresAuthentication

  @Parameter(title: "Task") var task: String

  init() {}
  init(task: String) { self.task = task }

  @MainActor
  func perform() async throws -> some IntentResult {
    guard let url = AppModel.savedWorkspaceURL(defaults: .standard) else {
      throw QuickTaskFailure(message: "Open QM and choose a workspace first.")
    }
    let client = APIClient(baseURL: url)
    guard client.hasSession else { throw QuickTaskFailure(message: "Open QM and sign in first.") }
    let me: Identity = try await client.fetch("me")
    let draft = try QuickTask.saveDraft(task, workspace: url, user: me.user)
    UserDefaults.standard.set(draft.threadRef, forKey: QuickTask.pendingDraftKey)
    return .result()
  }
}

/// Retains a shortcut-started call independently of any SwiftUI screen.
@MainActor @Observable
final class VoiceShortcutSession {
  static let shared = VoiceShortcutSession()
  private(set) var call: NativeVoiceModel?
  private(set) var foregroundRequest: UUID?
  private var preparing = false

  static func authorizedWorkspace(defaults: UserDefaults) throws -> URL {
    guard let url = AppModel.savedWorkspaceURL(defaults: defaults) else {
      throw QuickTaskFailure(message: "Open QM and choose a workspace first.")
    }
    guard defaults.string(forKey: AIConsent.key) == url.absoluteString else {
      throw QuickTaskFailure(message: "Open QM and agree to AI data sharing first.")
    }
    return url
  }

  func begin(in workspace: URL, showCall: Bool = false) async throws {
    if preparing || NativeVoiceCall.shared.active != nil || call?.connecting == true { return }
    let client = APIClient(baseURL: workspace)
    guard client.hasSession else { throw QuickTaskFailure(message: "Open QM and sign in first.") }
    guard AVAudioApplication.shared.recordPermission == .granted else {
      throw QuickTaskFailure(message: "Open Talk to QM and allow microphone access first.")
    }
    let voice = NativeVoiceModel(
      client: client, conversation: nil,
      microphonePermission: {
        AVAudioApplication.shared.recordPermission == .granted
      })
    preparing = true
    call = voice
    if showCall { foregroundRequest = UUID() }
    var didStart = false
    defer {
      preparing = false
      if !didStart, call === voice { end() }
    }
    await voice.load()
    try Task.checkCancellation()
    guard call === voice else { return }
    guard try Self.authorizedWorkspace(defaults: .standard) == workspace, client.hasSession else {
      throw QuickTaskFailure(message: "Your QM workspace changed. Try the shortcut again.")
    }
    guard voice.available else { throw QuickTaskFailure(message: voice.status) }
    await voice.start()
    try Task.checkCancellation()
    guard call === voice else { return }
    guard voice.connecting || voice.connected else {
      if let error = voice.callStartError { throw error }
      throw QuickTaskFailure(
        message: voice.status.isEmpty ? "QM couldn’t start the call." : voice.status)
    }
    didStart = true
  }

  func end() {
    call?.finish()
    call = nil
  }
}

struct StartQMLiveCallIntent: AppIntent {
  static let title: LocalizedStringResource = "Talk to QM"
  static let description = IntentDescription("Start a live two-way voice call with QM.")
  static let openAppWhenRun = false
  @available(iOS 26.0, *)
  static let supportedModes: IntentModes = [.background, .foreground(.dynamic)]
  static let authenticationPolicy = IntentAuthenticationPolicy.requiresAuthentication

  @MainActor
  func perform() async throws -> some IntentResult {
    let workspace = try VoiceShortcutSession.authorizedWorkspace(defaults: .standard)
    let session = VoiceShortcutSession.shared
    do {
      try await session.begin(in: workspace)
    } catch let error as NativeVoiceCallStartError {
      // If iOS won’t create the CallKit transaction in the background, retry exactly once
      // in the app for this same button press. Do not retry an already-started call.
      guard #available(iOS 26.0, *), systemContext.currentMode != .foreground,
        systemContext.currentMode.canContinueInForeground
      else { throw error }
      try await continueInForeground(alwaysConfirm: false)
      try await session.begin(in: workspace, showCall: true)
    }
    return .result()
  }
}

struct QMShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: StartQMLiveCallIntent(),
      phrases: ["Talk to \(.applicationName)", "Call \(.applicationName)"],
      shortTitle: "Talk to QM",
      systemImageName: "phone.fill")
    AppShortcut(
      intent: TypeTaskToQMIntent(),
      phrases: ["Type a task for \(.applicationName)", "Draft a task in \(.applicationName)"],
      shortTitle: "Type Task",
      systemImageName: "keyboard")
  }
}
