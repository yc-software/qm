import Foundation
import Testing
import os

@testable import QM

@MainActor
struct SavedAccountTests {
  private let defaults = UserDefaults(suiteName: "accounts-\(UUID().uuidString)")!

  private func server(user: String) -> NativeRouteProtocol.Server {
    let server = NativeRouteProtocol.Server()
    server.reply("GET /me", #"{"user":"\#(user)","companyName":"\#(user) Inc"}"#)
    server.reply("GET /api/sessions", #"{"sessions":[]}"#)
    server.reply("GET /api/contexts", #"{"contexts":[]}"#)
    server.reply("DELETE /api/push/device", #"{"ok":true}"#)
    return server
  }

  private func model(_ server: NativeRouteProtocol.Server) -> AppModel {
    AppModel(
      defaults: defaults, configuredURL: "https://\(server.host)",
      configuration: server.configuration)
  }

  @Test func switchingWorkspacesKeepsEachSessionToItsOwnServer() async throws {
    let first = server(user: "alice")
    let second = server(user: "bob")
    let model = model(first)
    try #require(model.client).saveSession("first-token")
    await model.load()
    try model.selectWorkspace("https://\(second.host)")
    #expect(model.client?.hasSession == false)
    try #require(model.client).saveSession("second-token")
    await model.load()
    #expect(model.accounts.map(\.title) == ["alice Inc", "bob Inc"])

    model.switchAccount(model.accounts[0])
    await model.load()
    #expect(model.identity?.user == "alice")
    #expect(first.calls.allSatisfy { $0.headers["Cookie"] == "portal_session=first-token" })
    #expect(second.calls.allSatisfy { $0.headers["Cookie"] == "portal_session=second-token" })

    model.pushToken = "0a1b"
    model.signOut(model.accounts[1])
    try await eventually { !second.calls(to: "DELETE /api/push/device").isEmpty }
    #expect(first.calls(to: "DELETE /api/push/device").isEmpty)
    let relaunched = self.model(second)
    #expect(relaunched.accounts.map(\.user) == ["alice"])
    #expect(relaunched.client?.hasSession == true)
    relaunched.signOut()
    #expect(relaunched.accounts.isEmpty)
    #expect(self.model(first).client?.hasSession == false)
  }

  @Test func secondAccountOnOneWorkspaceSwitchesWithoutSigningOut() async throws {
    let server = server(user: "alice")
    let model = model(server)
    try #require(model.client).saveSession("alice-token")
    await model.load()
    let alice = try #require(model.accounts.first)
    let added = APIClient(
      baseURL: alice.origin, configuration: server.configuration,
      account: alice.id + "#second")
    try added.saveSession("bob-token")
    server.reply("GET /me", #"{"user":"bob"}"#)
    let bob = SavedAccount(id: added.vault.account, origin: alice.origin, user: "bob")

    model.switchAccount(bob)
    await model.load()
    #expect(model.accounts.map(\.user) == ["alice", "bob"])
    let relaunched = self.model(server)
    #expect(relaunched.client?.vault.read() == "bob-token")
    relaunched.signOut()
    #expect(relaunched.accounts == [alice])
    relaunched.switchAccount(alice)
    #expect(relaunched.client?.vault.read() == "alice-token")
    relaunched.signOut()
  }

  private func browser(completes: @escaping @Sendable () -> Bool = { true }) -> SignIn {
    SignIn(
      authentication: WebAuthentication(callbackScheme: "qm-desktop") { url, _, completion in
        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let state = query.first { $0.name == "state" }?.value ?? ""
        let challenge = query.first { $0.name == "challenge" }?.value ?? ""
        var callback = URLComponents(string: "qm-desktop://auth/callback")!
        callback.queryItems = [
          .init(name: "state", value: state),
          .init(name: "code", value: challenge + ":" + state + "+/&="),
        ]
        let result = completes() ? callback.url : nil
        return .init(
          start: {
            completion(result, result == nil ? CancellationError() : nil)
            return true
          }, cancel: {})
      })
  }

  @Test func addedAccountWaitsForTheAnswerAndNotMeKeepsTheFirstAccount() async throws {
    let server = NativeRouteProtocol.Server()
    let tokens = OSAllocatedUnfairLock(initialState: ["bob-token", "alice-again-token"])
    server.state.withLock {
      $0.responder = { call in
        switch call.route {
        case "GET /me":
          switch call.headers["Cookie"] {
          case "portal_session=alice-token": .init(body: #"{"user":"alice"}"#)
          case "portal_session=bob-token": .init(body: #"{"user":"bob","permissions":["push"]}"#)
          default: .init(body: #"{"user":"alice","permissions":["push"]}"#)
          }
        case "GET /api/sessions": .init(body: #"{"sessions":[]}"#)
        case "GET /api/contexts": .init(body: #"{"contexts":[]}"#)
        case "GET /auth/desktop/redeem": .init(status: 405)
        case "POST /auth/desktop/redeem":
          .init(
            body: #"{"ok":true}"#,
            headers: [
              "Set-Cookie": "portal_session=\(tokens.withLock { $0.removeLast() }); Path=/; Secure"
            ])
        default: .init(body: #"{"ok":true}"#)
        }
      }
    }
    let model = AppModel(
      defaults: defaults, configuredURL: "https://\(server.host)",
      configuration: server.configuration, signIn: browser())
    model.pushToken = "0a1b"
    let alice = try #require(model.client)
    let draft = DraftStore(account: alice.baseURL.absoluteString + "alice", thread: "web:alice:1")
    try draft.write(.init(text: "unsent"))
    try alice.saveSession("alice-token")
    defaults.set(alice.baseURL.absoluteString, forKey: AIConsent.key)
    await model.load()

    #expect(try await model.addAccount())
    await model.load()
    #expect(model.confirmingAccount)
    #expect(model.identity?.user == "alice")
    #expect(alice.vault.read() == "alice-token")
    await model.registerPushDevice("0a1b")
    #expect(server.calls(to: "PUT /api/push/device").isEmpty)

    await model.signInAsSomeoneElse()
    #expect(draft.read().text == "unsent")
    #expect(server.calls(to: "DELETE /api/push/device").isEmpty)
    #expect(model.confirmingAccount)
    #expect(model.identity?.user == "bob")
    #expect(model.accounts.map(\.user) == ["alice", nil])
    await model.registerPushDevice("0a1b")
    #expect(server.calls(to: "PUT /api/push/device").isEmpty)
    model.confirmingAccount = false
    await model.registerPushDevice("0a1b")
    #expect(
      server.calls(to: "PUT /api/push/device").map { $0.headers["Cookie"] }
        == ["portal_session=bob-token"])

    model.switchAccount(try #require(model.accounts.first))
    #expect(model.accounts.map(\.user) == ["alice", "bob"])
    #expect(model.client?.vault.read() == "alice-token")
    model.accounts.forEach(model.signOut)
    #expect(draft.read().text.isEmpty)
  }

  @Test func cancelingAfterNotMeReturnsToTheFirstAccount() async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [SignInProtocol.self]
    let answers = OSAllocatedUnfairLock(initialState: [false, true])
    let model = AppModel(
      defaults: defaults, configuredURL: "https://\(UUID().uuidString.lowercased()).example",
      configuration: configuration,
      signIn: browser { answers.withLock { $0.removeLast() } })
    try #require(model.client).saveSession("current-session")
    #expect(try await model.addAccount())

    await model.signInAsSomeoneElse()
    #expect(model.client?.vault.read() == "current-session")
    #expect(!model.confirmingAccount)
    #expect(model.accounts.count == 1)
    model.accounts.forEach(model.signOut)
  }

  @Test(arguments: [true, false])
  func addingAnAccountKeepsTheCurrentSession(completes: Bool) async throws {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [SignInProtocol.self]
    let model = AppModel(
      defaults: defaults, configuredURL: "https://\(UUID().uuidString.lowercased()).example",
      configuration: configuration, signIn: browser { completes })
    let current = try #require(model.client)
    try current.saveSession("current-session")

    #expect(try await model.addAccount() == completes)
    #expect(model.confirmingAccount == completes)
    #expect((model.client === current) == !completes)
    #expect(current.vault.read() == "current-session")
    #expect(model.client?.vault.read() == (completes ? "test-session" : "current-session"))
    #expect(model.accounts.count == (completes ? 2 : 0))
    model.accounts.forEach(model.signOut)
    current.vault.delete()
  }

  @Test func notificationOpensTheWorkspaceItCameFrom() async throws {
    let first = server(user: "alice")
    let second = server(user: "bob")
    first.reply(
      "GET /api/sessions/row",
      #"{"session":{"id":"s1","scopeId":"personal:alice","threadRef":"web:alice:1","surface":"web"}}"#
    )
    let model = model(first)
    try #require(model.client).saveSession("first-token")
    await model.load()
    try model.selectWorkspace("https://\(second.host)")
    try #require(model.client).saveSession("second-token")
    await model.load()

    first.hold("GET /me")
    let opening = Task { await model.openNotified("s1") }
    try await eventually { first.isHeld("GET /me") }
    let overtaking = Task { await model.restore() }
    try await eventually { first.calls(to: "GET /me").count == 3 }
    first.release("GET /me")
    await opening.value
    #expect(model.client?.baseURL.host() == first.host)
    #expect(model.notifiedConversation?.id == "s1")
    await overtaking.value
    #expect(model.identity?.user == "alice")

    second.reply(
      "GET /api/sessions/row",
      #"{"session":{"id":"s2","scopeId":"personal:bob","threadRef":"web:bob:2","surface":"web"}}"#)
    let asked = first.calls(to: "GET /api/sessions/row").count
    await model.openNotified("s2", workspace: "https://\(second.host)")
    #expect(model.identity?.user == "bob")
    #expect(model.notifiedConversation?.id == "s2")
    model.notifiedConversation = nil
    await model.openNotified("s3", workspace: "https://signed-out.example")
    #expect(model.notifiedConversation == nil)
    #expect(model.identity?.user == "bob")
    #expect(first.calls(to: "GET /api/sessions/row").count == asked)
    #expect(second.calls(to: "GET /api/sessions/row").map(\.query) == ["id=s1", "id=s2"])
    model.accounts.forEach(model.signOut)
  }

  @Test func notificationOffersSignInOnceEverySessionThereHasExpired() async throws {
    let first = server(user: "carol")
    let second = server(user: "bob")
    let origins = try [first, second].map { try #require(URL(string: "https://\($0.host)")) }
    let expired = SavedAccount(id: origins[0].absoluteString, origin: origins[0], user: "alice")
    let carol = SavedAccount(id: expired.id + "#carol", origin: origins[0], user: "carol")
    let bob = SavedAccount(id: origins[1].absoluteString, origin: origins[1], user: "bob")
    defaults.set(try JSONEncoder().encode([expired, carol, bob]), forKey: "savedAccounts")
    try SessionVault(account: carol.id).write("carol-token")
    try SessionVault(account: bob.id).write("bob-token")
    let model = model(second)

    await model.openNotified("deleted", workspace: expired.id)
    #expect(first.calls(to: "GET /api/sessions/row").count == 1)
    #expect(model.client?.vault.account == bob.id)

    model.signOut(carol)
    await model.openNotified("s1", workspace: expired.id)
    #expect(model.client?.vault.account == expired.id)
    #expect(model.error == "Your session expired. Sign in again to continue.")
    model.accounts.forEach(model.signOut)
  }

  @Test func removingTheLastAccountReturnsToAnOrdinarySignIn() async throws {
    let server = server(user: "alice")
    let model = model(server)
    try #require(model.client).saveSession("alice-token")
    await model.load()
    let alice = try #require(model.accounts.first)
    let bob = SavedAccount(id: alice.id + "#second", origin: alice.origin, user: "bob")
    try SessionVault(account: bob.id).write("bob-token")
    model.switchAccount(bob)

    model.signOut()
    #expect(model.client?.vault.account == bob.id)
    model.signOut(alice)
    #expect(model.client?.vault.account == alice.origin.absoluteString)
    #expect(self.model(server).client?.vault.account == alice.origin.absoluteString)
  }
}
