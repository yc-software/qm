import AVFAudio
import AppIntents
import Combine
import Foundation
import Observation

enum QuickTask {
  @MainActor
  static func authorizedAccount(defaults: UserDefaults = .standard) throws -> SavedAccount {
    guard let account = SavedAccounts.selected(in: defaults) else {
      throw QuickTaskFailure(message: "Open QM and choose a workspace first.")
    }
    guard AIConsent.saved(in: defaults).agreement(in: account.origin) != nil else {
      throw QuickTaskFailure(message: "Open QM and agree to AI data sharing first.")
    }
    return account
  }

  @MainActor
  static func signedInClient(for account: SavedAccount) throws -> APIClient {
    let client = APIClient(baseURL: account.origin, account: account.id)
    guard client.hasSession else { throw QuickTaskFailure(message: "Open QM and sign in first.") }
    return client
  }

  @MainActor
  static func send(
    _ text: String, client: APIClient, idempotencyKey: String = UUID().uuidString.lowercased(),
    timezone: String = TimeZone.current.identifier
  ) async throws -> Conversation {
    let task = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !task.isEmpty else { throw QMError.rejected("Say or type a task for QM.") }
    let me: Identity = try await client.fetch("me")
    let conversation = Conversation.draft(user: me.user, scopeId: me.scope)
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
    let client = try QuickTask.signedInClient(for: QuickTask.authorizedAccount())
    do {
      _ = try await QuickTask.send(task, client: client)
    } catch {
      Log.background.failure("Sending a task from a shortcut", error)
      throw QuickTaskFailure(message: error.localizedDescription)
    }
    return .result(dialog: "Sent. QM is on it.")
  }
}

@MainActor @Observable
final class VoiceShortcutSession {
  static let shared = VoiceShortcutSession()
  private(set) var call: NativeVoiceModel?
  private(set) var foregroundRequest: UUID?
  private var preparing = false
  private var authorizationMonitor: AnyCancellable?

  func begin(for account: SavedAccount, showCall: Bool = false) async throws {
    if preparing || NativeVoiceCall.shared.active != nil || call?.connecting == true { return }
    let client = try QuickTask.signedInClient(for: account)
    guard AVAudioApplication.shared.recordPermission == .granted else {
      throw QuickTaskFailure(message: "Open Talk to QM and allow microphone access first.")
    }
    let voice = NativeVoiceModel(client: client, conversation: nil)
    preparing = true
    hold(voice, for: account)
    if showCall { foregroundRequest = UUID() }
    var didStart = false
    defer {
      preparing = false
      if !didStart, call === voice { end() }
    }
    await voice.load()
    try Task.checkCancellation()
    guard call === voice else { return }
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

  func hold(_ voice: NativeVoiceModel, for account: SavedAccount) {
    call = voice
    authorizationMonitor = NotificationCenter.default
      .publisher(for: UserDefaults.didChangeNotification)
      .receive(on: DispatchQueue.main).sink { [weak self] _ in
        MainActor.assumeIsolated {
          if (try? QuickTask.authorizedAccount()) != account { self?.end() }
        }
      }
  }

  func end() {
    authorizationMonitor = nil
    call?.finish()
    call = nil
  }
}

struct StartQMLiveCallIntent: AppIntent {
  static let title: LocalizedStringResource = "Talk to QM"
  static let description = IntentDescription("Starts a live two-way voice call with QM.")
  static let openAppWhenRun = false
  @available(iOS 26.0, *)
  static let supportedModes: IntentModes = [.background, .foreground(.dynamic)]
  static let authenticationPolicy = IntentAuthenticationPolicy.requiresAuthentication

  @MainActor
  func perform() async throws -> some IntentResult {
    let account = try QuickTask.authorizedAccount()
    let session = VoiceShortcutSession.shared
    do {
      try await session.begin(for: account)
    } catch let error as NativeVoiceCallStartError {
      guard #available(iOS 26.0, *), systemContext.currentMode != .foreground,
        systemContext.currentMode.canContinueInForeground
      else { throw error }
      try await continueInForeground(alwaysConfirm: false)
      try await session.begin(for: account, showCall: true)
    }
    return .result()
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
    AppShortcut(
      intent: StartQMLiveCallIntent(),
      phrases: ["Talk to \(.applicationName)", "Call \(.applicationName)"],
      shortTitle: "Talk to QM",
      systemImageName: "phone.fill")
  }
}
