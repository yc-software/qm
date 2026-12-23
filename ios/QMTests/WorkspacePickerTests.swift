import SwiftUI
import XCTest
import os

@testable import QM

@MainActor
final class WorkspacePickerTests: XCTestCase {
  func defaults() -> UserDefaults {
    let name = "workspace-picker-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: name)!
    addTeardownBlock { defaults.removePersistentDomain(forName: name) }
    return defaults
  }

  private func signedInModel() throws -> AppModel {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [ForegroundSyncProtocol.self]
    let model = AppModel(
      defaults: defaults(), configuredURL: "https://\(UUID().uuidString).example",
      configuration: configuration)
    try XCTUnwrap(model.client).saveSession("current-token")
    addTeardownBlock { @MainActor in model.signOut() }
    return model
  }

  private func waitForHeldRequest(_ key: String, count: Int) async throws {
    try await eventually("The expected held request never arrived: \(key), request \(count)") {
      ForegroundSyncProtocol.pending.withLock { $0[key]?[count] != nil }
    }
  }

  func testSwitchingWorkspacesKeepsEachSession() throws {
    let preferences = defaults()
    let original = "https://\(UUID().uuidString.lowercased()).example"
    let model = AppModel(defaults: preferences, configuredURL: original)
    let old = try XCTUnwrap(model.client)
    addTeardownBlock { @MainActor in old.signOut() }
    let generation = old.generation
    try old.saveSession("old-workspace-token")
    let next = "https://\(UUID().uuidString.lowercased()).example"
    try model.selectWorkspace("  \(next):443/ \n")
    XCTAssertEqual(model.client?.baseURL.absoluteString, next)
    XCTAssertNotEqual(old.generation, generation)
    XCTAssertFalse(model.client?.hasSession ?? true)
    XCTAssertNil(model.identity)
    XCTAssertTrue(model.conversations.isEmpty)
    let restored = AppModel(defaults: preferences, configuredURL: original)
    XCTAssertEqual(restored.client?.baseURL.absoluteString, next)
    try model.selectWorkspace(original)
    XCTAssertEqual(model.client?.baseURL.absoluteString, original)
    XCTAssertTrue(model.client?.hasSession ?? false)
  }

  private func clearSessions() {
    for account in SessionVault.accounts() { SessionVault(account: account).delete() }
  }

  func testUpdatingFromABuildWithItsOwnAddressKeepsTheSignedInWorkspace() throws {
    clearSessions()
    addTeardownBlock { @MainActor in self.clearSessions() }
    let preferences = defaults()
    let workspace = "https://built-in.example"
    try SessionVault(account: "https://older.example").write("older-token")
    try SessionVault(account: workspace).write("session-from-1.0")
    try SessionVault(account: DemoWorkspace.origin.absoluteString).write("demo")

    let updated = AppModel(defaults: preferences)
    XCTAssertEqual(updated.client?.baseURL.absoluteString, workspace)
    XCTAssertEqual(updated.client?.vault.read(), "session-from-1.0")
    XCTAssertEqual(updated.client?.hasSession, true)

    updated.signOut()
    let relaunched = AppModel(defaults: preferences)
    XCTAssertEqual(relaunched.client?.baseURL.absoluteString, workspace)
    XCTAssertEqual(relaunched.client?.hasSession, false)
  }

  func testUpdatingFrom10StaysSignedInAcrossAccountSwitchesAndAsksForConsentAgain() async throws {
    clearSessions()
    addTeardownBlock { @MainActor in self.clearSessions() }
    let server = NativeRouteProtocol.Server()
    server.reply("GET /me", #"{"user":"alice","companyName":"Alice Inc"}"#)
    server.reply("GET /api/sessions", #"{"sessions":[]}"#)
    server.reply("GET /api/contexts", #"{"contexts":[]}"#)
    let builtIn = "https://\(server.host)"
    let stored: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "org.qm.portal-session",
      kSecAttrAccount as String: builtIn,
      kSecValueData as String: Data("session-from-1.0".utf8),
      kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
    ]
    XCTAssertEqual(SecItemAdd(stored as CFDictionary, nil), errSecSuccess)
    let preferences = defaults()
    preferences.set(builtIn, forKey: "aiDataSharingWorkspace")

    let updated = AppModel(defaults: preferences, configuration: server.configuration)
    await updated.restore()
    XCTAssertEqual(updated.identity?.user, "alice")
    XCTAssertEqual(server.calls.count, 3)
    XCTAssertTrue(
      server.calls.allSatisfy { $0.headers["Cookie"] == "portal_session=session-from-1.0" })
    XCTAssertEqual(updated.accounts.map(\.id), [builtIn])
    XCTAssertFalse(AIConsent.saved(in: preferences)[try XCTUnwrap(URL(string: builtIn))])
    XCTAssertThrowsError(try QuickTask.authorizedAccount(defaults: preferences))

    try updated.selectWorkspace("https://other.example")
    XCTAssertEqual(updated.client?.hasSession, false)
    updated.switchAccount(try XCTUnwrap(updated.accounts.first))
    let relaunched = AppModel(defaults: preferences, configuration: server.configuration)
    XCTAssertEqual(relaunched.client?.baseURL.absoluteString, builtIn)
    XCTAssertEqual(relaunched.client?.vault.read(), "session-from-1.0")
  }

  func testAddingAnAccountAsksWhoSignedInWhileThePickerCloses() async throws {
    clearSessions()
    addTeardownBlock { @MainActor in
      self.clearSessions()
      UserDefaults.standard.removeObject(forKey: AIConsent.key)
    }
    let server = NativeRouteProtocol.Server()
    let unreachable = OSAllocatedUnfairLock(initialState: false)
    server.state.withLock {
      $0.responder = { call in
        let bob = call.headers["Cookie"] == "portal_session=bob-token"
        return switch call.route {
        case "GET /auth/desktop/redeem": .init(status: 405)
        case "POST /auth/desktop/redeem":
          .init(
            body: #"{"ok":true}"#,
            headers: ["Set-Cookie": "portal_session=bob-token; Path=/; Secure"])
        case "GET /me" where !bob && unreachable.withLock { $0 }: .init(status: 503)
        case "GET /me": .init(body: bob ? #"{"user":"bob"}"# : #"{"user":"alice"}"#)
        case "GET /api/sessions": .init(body: #"{"sessions":[]}"#)
        case "GET /api/contexts": .init(body: #"{"contexts":[]}"#)
        default: .init(status: 404)
        }
      }
    }
    let browser = WebAuthentication(callbackScheme: "qm-desktop") { url, _, completion in
      let state = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?
        .first { $0.name == "state" }?.value
      let callback = URL(string: "qm-desktop://auth/callback?code=c&state=\(state ?? "")")
      return .init(
        start: {
          completion(callback, nil)
          return true
        }, cancel: {})
    }
    let workspace = "https://\(server.host)"
    let preferences = defaults()
    UserDefaults.standard.set(workspace, forKey: AIConsent.key)
    try SessionVault(account: workspace).write("alice-token")
    await AppModel(
      defaults: preferences, configuredURL: workspace, configuration: server.configuration
    ).load()
    unreachable.withLock { $0 = true }
    let model = AppModel(
      defaults: preferences, configuration: server.configuration,
      signIn: SignIn(authentication: browser))

    enableAccessibilityElements()
    let controller = UIHostingController(
      rootView: RootView(model: model).environment(\.scenePhase, .active))
    try await hosting(controller) { window in
      try await self.press("Change workspace", in: window)
      try await self.press("Add another account here", in: window)
      try await eventually("Nobody was asked: \(String(describing: model.identity?.user))") {
        (controller.presentedViewController as? UIAlertController)?.title == "Continue as bob?"
      }
    }
  }

  private func press(_ label: String, in root: UIView) async throws {
    let elements = { accessibleElements(in: root) }
    try await eventually("No \(label) among \(elements().compactMap(\.accessibilityLabel))") {
      elements().first { $0.accessibilityLabel == label }?.accessibilityActivate() == true
    }
  }

  func testAFreshInstallHasNoWorkspaceUntilOneIsChosen() {
    clearSessions()
    let preferences = defaults()

    XCTAssertNil(AppModel(defaults: preferences).client)
    XCTAssertNil(preferences.string(forKey: "workspaceOrigin"))
  }

  func testWorkspaceLinkSwitchesOnlyAfterConfirmation() throws {
    let model = AppModel(defaults: defaults(), configuredURL: "https://current.example")
    let client = try XCTUnwrap(model.client)
    try client.saveSession("current-token")
    model.openWorkspaceLink(URL(string: "qm://workspace?origin=https://CURRENT.example:443")!)
    XCTAssertNil(model.linkedWorkspace)
    model.openWorkspaceLink(URL(string: "qm://connection/callback?state=x")!)
    XCTAssertNil(model.linkedWorkspace)
    XCTAssertNil(model.error)
    for bad in [
      "qm://workspace?origin=http://remote.example", "qm://workspace?origin=https://a.example/path",
      "qm://workspace?origin=https://a.example&origin=https://b.example", "qm://workspace",
    ] {
      model.error = nil
      model.openWorkspaceLink(URL(string: bad)!)
      XCTAssertNil(model.linkedWorkspace, bad)
      XCTAssertNotNil(model.error, bad)
    }
    model.openWorkspaceLink(URL(string: "qm://workspace?origin=https%3A%2F%2Fnext.example")!)
    XCTAssertEqual(model.linkedWorkspace?.absoluteString, "https://next.example")
    XCTAssertTrue(model.client === client)
    XCTAssertTrue(client.hasSession)
    XCTAssertTrue(model.confirmLinkedWorkspace())
    XCTAssertEqual(model.client?.baseURL.absoluteString, "https://next.example")
    XCTAssertFalse(client.hasSession)
    XCTAssertNil(model.linkedWorkspace)
    XCTAssertFalse(model.confirmLinkedWorkspace())
  }

  func testManagedConfigurationChoosesTheWorkspaceAndAsksBeforeLeavingASession() throws {
    clearSessions()
    let preferences = defaults()
    func manage(_ address: String?) {
      preferences.set(
        address.map { ["WorkspaceURL": $0] }, forKey: "com.apple.configuration.managed")
    }
    manage(" QM.example:443/ ")
    let model = AppModel(defaults: preferences, configuredURL: "")
    XCTAssertEqual(model.client?.baseURL.absoluteString, "https://qm.example")

    manage("http://remote.example")
    model.applyManagedConfiguration()
    XCTAssertEqual(model.client?.baseURL.absoluteString, "https://qm.example")
    XCTAssertNotNil(model.error)

    model.error = nil
    manage("")
    model.applyManagedConfiguration()
    XCTAssertEqual(model.client?.baseURL.absoluteString, "https://qm.example")
    XCTAssertNil(model.error)

    let client = try XCTUnwrap(model.client)
    try client.saveSession("current-token")
    defer { client.vault.delete() }
    manage("next.example")
    model.applyManagedConfiguration()
    XCTAssertTrue(model.client === client)
    XCTAssertEqual(model.linkedWorkspace?.absoluteString, "https://next.example")
    let relaunched = AppModel(defaults: preferences, configuredURL: "")
    XCTAssertEqual(relaunched.linkedWorkspace?.absoluteString, "https://next.example")
    model.linkedWorkspace = nil
    model.applyManagedConfiguration()
    XCTAssertNil(model.linkedWorkspace)
    manage(nil)
    model.applyManagedConfiguration()
    XCTAssertTrue(model.client === client)
  }

  func testInvalidWorkspaceChangesPreserveCurrentClientWhileLoading() throws {
    let model = AppModel(defaults: defaults(), configuredURL: "https://qm.example")
    let client = model.client
    model.loading = true
    for raw in [
      "http://remote.example", "https://user:secret@qm.example", "https://qm.example/private",
      "https://qm.example?token=secret", "file:///tmp/test", "https://qm.example#section", "",
    ] {
      XCTAssertThrowsError(try model.selectWorkspace(raw))
      XCTAssertTrue(model.client === client)
      XCTAssertTrue(model.loading)
    }
  }

  func testWorkspaceSwitchDuringRestoreIgnoresLateSuccessAndFailure() async throws {
    for status in [200, 503] {
      let model = try signedInModel()
      let old = try XCTUnwrap(model.client)
      let identityKey = old.url("me").absoluteString
      let listKey = old.url("api/sessions").absoluteString
      ForegroundSyncProtocol.held.withLock {
        $0[identityKey] = 1
        $0[listKey] = 1
      }
      ForegroundSyncProtocol.statusCodes.withLock { $0[identityKey] = [1: status] }
      let restore = Task { await model.restore() }
      defer { restore.cancel() }
      try await waitForHeldRequest(identityKey, count: 1)
      try await waitForHeldRequest(listKey, count: 1)
      XCTAssertTrue(model.loading)

      let next = "https://\(UUID().uuidString.lowercased()).example"
      try model.selectWorkspace(next)
      let current = try XCTUnwrap(model.client)
      addTeardownBlock { @MainActor in old.signOut() }
      XCTAssertFalse(current === old)
      XCTAssertEqual(current.baseURL.absoluteString, next)
      XCTAssertFalse(model.loading)
      XCTAssertNil(model.identity)
      XCTAssertTrue(model.conversations.isEmpty)
      XCTAssertFalse(model.hasLoadedConversations)
      try current.saveSession("new-workspace-token")
      model.error = "New workspace error"

      ForegroundSyncProtocol.release(identityKey, count: 1)
      ForegroundSyncProtocol.release(listKey, count: 1)
      await restore.value

      XCTAssertTrue(model.client === current)
      XCTAssertTrue(current.hasSession)
      XCTAssertFalse(model.loading)
      XCTAssertNil(model.identity)
      XCTAssertTrue(model.conversations.isEmpty)
      XCTAssertFalse(model.hasLoadedConversations)
      XCTAssertEqual(model.error, "New workspace error")
    }
  }

  func testChoosingSameWorkspaceDuringRestorePreservesSessionAndDraft() async throws {
    let model = try signedInModel()
    let client = try XCTUnwrap(model.client)
    await model.load()
    let identity = try XCTUnwrap(model.identity)
    let generation = client.generation
    let draft = DraftStore(
      account: client.baseURL.absoluteString + identity.user, thread: "web:test:unsent")
    try draft.write(.init(text: "Keep this unsent message"))
    let key = client.url("me").absoluteString
    ForegroundSyncProtocol.held.withLock { $0[key] = 2 }
    let restore = Task { await model.restore() }
    defer { restore.cancel() }
    try await waitForHeldRequest(key, count: 2)
    XCTAssertTrue(model.loading)

    try model.selectWorkspace(client.baseURL.absoluteString.uppercased() + ":443/")

    XCTAssertTrue(model.client === client)
    XCTAssertTrue(client.hasSession)
    XCTAssertEqual(client.generation, generation)
    XCTAssertEqual(model.identity?.user, identity.user)
    XCTAssertTrue(model.loading)
    XCTAssertEqual(draft.read().text, "Keep this unsent message")
    ForegroundSyncProtocol.release(key, count: 2)
    await restore.value
    XCTAssertFalse(model.loading)
    XCTAssertEqual(draft.read().text, "Keep this unsent message")
  }

  func testWorkspaceAddressAddsAHelpfulDefaultScheme() {
    XCTAssertEqual(
      WorkspaceAddress.url("qm.example.com")?.absoluteString, "https://qm.example.com")
    for link in ["https://qm.example.com/ios", "https://qm.example.com/ios/"] {
      XCTAssertEqual(WorkspaceAddress.url(link)?.absoluteString, "https://qm.example.com", link)
    }
    #if DEBUG
      XCTAssertEqual(
        WorkspaceAddress.url("10.0.0.2:8113")?.absoluteString,
        "https://10.0.0.2:8113")
      XCTAssertEqual(
        WorkspaceAddress.url("http://192.168.1.20:8113/")?.absoluteString,
        "http://192.168.1.20:8113")
      XCTAssertNil(WorkspaceAddress.url("http://remote.example:8113"))
      XCTAssertNil(WorkspaceAddress.url("http://fc.example:8113"))
      XCTAssertNil(WorkspaceAddress.url("http://foo.10.0.0.1"))
      XCTAssertNil(WorkspaceAddress.url("http://10.0.0.1.foo"))
    #endif
  }

  func testLateMutationDoesNotChangeNewWorkspaceError() async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [LateResponseProtocol.self]
    let model = AppModel(
      defaults: defaults(), configuredURL: "https://\(UUID().uuidString).example",
      configuration: configuration)
    let client = try XCTUnwrap(model.client)
    try client.saveSession("current-token")
    defer { client.signOut() }
    let conversation = Conversation(
      id: "session", scopeId: "personal:alice", threadRef: "web:alice:one", surface: "web",
      canContinue: true)
    let update = Task { await model.update(conversation, patch: ["title": "Changed"]) }
    try await LateResponseProtocol.waitForRequest()
    XCTAssertEqual(model.updatingConversationIDs, [conversation.id])
    try model.selectWorkspace("https://\(UUID().uuidString).example")
    XCTAssertTrue(model.updatingConversationIDs.isEmpty)
    model.error = "New workspace error"
    LateResponseProtocol.respond()
    await update.value
    XCTAssertEqual(model.error, "New workspace error")
    XCTAssertFalse(model.loading)
  }

  func testExpiredMutationAllowsReauthenticationAndKeepsNewMutationPending() async throws {
    let model = try signedInModel()
    let client = try XCTUnwrap(model.client)
    await model.load()
    let conversation = try XCTUnwrap(model.conversations.first)
    XCTAssertTrue(model.hasLoadedConversations)
    let key = client.url("api/sessions/\(conversation.id)").absoluteString
    ForegroundSyncProtocol.held.withLock { $0[key] = 1 }
    let oldUpdate = Task { await model.update(conversation, patch: ["title": "Old title"]) }
    defer { oldUpdate.cancel() }
    try await waitForHeldRequest(key, count: 1)
    XCTAssertEqual(model.updatingConversationIDs, [conversation.id])

    let expiredConversation = Conversation(
      id: "expired", scopeId: "personal:test", threadRef: "web:test:expired", surface: "web")
    let expiredKey = client.url("api/sessions/expired").absoluteString
    ForegroundSyncProtocol.statusCodes.withLock { $0[expiredKey] = [1: 401] }
    await model.update(expiredConversation, patch: ["pinned": true])
    XCTAssertFalse(client.hasSession)
    XCTAssertNil(model.identity)
    XCTAssertTrue(model.conversations.isEmpty)
    XCTAssertFalse(model.hasLoadedConversations)
    XCTAssertTrue(model.updatingConversationIDs.isEmpty)

    try client.saveSession("new-token")
    await model.load()
    XCTAssertTrue(model.hasLoadedConversations)
    ForegroundSyncProtocol.held.withLock { $0[key] = 2 }
    let newUpdate = Task { await model.update(conversation, patch: ["title": "New title"]) }
    defer { newUpdate.cancel() }
    try await waitForHeldRequest(key, count: 2)
    model.resetAfterSessionLoss()
    XCTAssertNotNil(model.identity)
    XCTAssertTrue(model.hasLoadedConversations)
    XCTAssertEqual(model.updatingConversationIDs, [conversation.id])

    ForegroundSyncProtocol.release(key, count: 1)
    await oldUpdate.value
    XCTAssertEqual(model.updatingConversationIDs, [conversation.id])
    XCTAssertNil(model.error)

    ForegroundSyncProtocol.release(key, count: 2)
    await newUpdate.value
    XCTAssertTrue(model.updatingConversationIDs.isEmpty)
    XCTAssertNil(model.error)
    XCTAssertEqual(ForegroundSyncProtocol.counts.withLock { $0[key] }, 2)

    await model.update(expiredConversation, patch: ["pinned": true])
    XCTAssertEqual(ForegroundSyncProtocol.counts.withLock { $0[expiredKey] }, 2)
    XCTAssertTrue(model.updatingConversationIDs.isEmpty)
    XCTAssertNil(model.error)
  }

  func testSignedOutLoadClearsPendingMutationsAndInitialLoadState() async throws {
    let model = try signedInModel()
    let client = try XCTUnwrap(model.client)
    await model.load()
    let conversation = try XCTUnwrap(model.conversations.first)
    let key = client.url("api/sessions/\(conversation.id)").absoluteString
    ForegroundSyncProtocol.held.withLock { $0[key] = 1 }
    let update = Task { await model.update(conversation, patch: ["pinned": true]) }
    defer { update.cancel() }
    try await waitForHeldRequest(key, count: 1)

    let listKey = client.url("api/sessions").absoluteString
    ForegroundSyncProtocol.statusCodes.withLock { $0[listKey] = [2: 401] }
    await model.load(refreshIdentity: false)
    XCTAssertFalse(client.hasSession)
    XCTAssertNil(model.identity)
    XCTAssertTrue(model.conversations.isEmpty)
    XCTAssertFalse(model.loading)
    XCTAssertFalse(model.hasLoadedConversations)
    XCTAssertTrue(model.updatingConversationIDs.isEmpty)
    XCTAssertNotNil(model.error)

    ForegroundSyncProtocol.release(key, count: 1)
    await update.value
    XCTAssertTrue(model.updatingConversationIDs.isEmpty)
  }

  func testChoosingSameWorkspaceDoesNotSignOut() throws {
    let origin = "https://\(UUID().uuidString.lowercased()).example"
    let model = AppModel(defaults: defaults(), configuredURL: origin.uppercased() + ":443/")
    let client = try XCTUnwrap(model.client)
    try client.saveSession("current-token")
    defer { client.signOut() }
    try model.selectWorkspace(origin + "/")
    XCTAssertTrue(model.client === client)
    XCTAssertTrue(client.hasSession)
  }
}
