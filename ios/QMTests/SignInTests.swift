import CryptoKit
import XCTest
import os

@testable import QM

final class SignInProtocol: URLProtocol, @unchecked Sendable {
  private struct Redemptions: Sendable {
    var arrived: Set<String> = []
    var held: [String: @Sendable () -> Void] = [:]
  }
  private static let redemptions = OSAllocatedUnfairLock(initialState: Redemptions())

  static func arrived(_ host: String) -> Bool {
    redemptions.withLock { $0.arrived.contains(host) }
  }

  static func release(_ host: String) {
    redemptions.withLock { $0.held.removeValue(forKey: host) }?()
  }

  private static func answer(to url: URL) -> Int {
    if url.host()!.hasPrefix("website") { return 404 }
    return url.path == "/auth/desktop/redeem" && !url.host()!.hasPrefix("homepage") ? 405 : 200
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func startLoading() {
    let fields =
      URLComponents(
        string: "https://example.test/?" + String(decoding: request.bodyData, as: UTF8.self))?
      .queryItems ?? []
    let code = fields.first { $0.name == "code" }?.value ?? ""
    let verifier = fields.first { $0.name == "verifier" }?.value ?? ""
    let state = fields.first { $0.name == "state" }?.value ?? ""
    let challenge = Data(SHA256.hash(data: Data(verifier.utf8))).base64URL
    let valid =
      code == challenge + ":" + state + "+/&=" && verifier.count == 43
      && request.url?.path == "/auth/desktop/redeem" && request.httpMethod == "POST"
      && request.value(forHTTPHeaderField: "Content-Type") == "application/x-www-form-urlencoded"
      && request.value(forHTTPHeaderField: "Origin") == "https://\(request.url!.host!)"
      && request.value(forHTTPHeaderField: "Cookie") == nil
    let missingCookie = request.url!.host!.hasPrefix("missing")
    let malformed = request.url!.host!.hasPrefix("malformed")
    let response = HTTPURLResponse(
      url: request.url!,
      statusCode: request.httpMethod == "GET"
        ? Self.answer(to: request.url!)
        : request.url!.host!.hasPrefix("unauthorized") ? 401 : (valid ? 200 : 400),
      httpVersion: nil,
      headerFields: missingCookie
        ? [:]
        : [
          "Set-Cookie":
            "portal_session=test-session; Path=/; Secure; HttpOnly, portal_user=alice; Path=/; Secure, portal_impersonate=; Path=/; Max-Age=0"
        ])!
    let respond: @Sendable () -> Void = { [self] in
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(
        self,
        didLoad: Data(
          (malformed
            ? "{}"
            : "{\"ok\":\(valid),\"user\":\"rasha\",\"sessions\":[],\"contexts\":[]}").utf8))
      client?.urlProtocolDidFinishLoading(self)
    }
    let host = request.url!.host!
    if host.hasPrefix("held"), request.httpMethod == "POST" {
      Self.redemptions.withLock {
        $0.arrived.insert(host)
        $0.held[host] = respond
      }
    } else {
      DispatchQueue.global().async(execute: respond)
    }
  }
  override func stopLoading() {}
}

@MainActor
final class SignInTests: XCTestCase {
  private func client(_ prefix: String = "success") -> APIClient {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [SignInProtocol.self]
    return APIClient(
      baseURL: URL(string: "https://\(prefix)-\(UUID().uuidString).example.test")!,
      configuration: configuration)
  }

  private func redemption(_ client: APIClient) async throws {
    try await eventually("The redemption request never arrived") {
      SignInProtocol.arrived(client.baseURL.host!)
    }
  }

  private func signIn(
    wrongState: Bool = false, scheme: String = "qm-desktop", duplicate: String? = nil,
    onOpen: @escaping (_ ephemeral: Bool) -> Void = { _ in }
  ) -> SignIn {
    SignIn(
      authentication: WebAuthentication { url, ephemeral, completion in
        onOpen(ephemeral)
        XCTAssertEqual(url.path, "/auth/desktop")
        let fields = URLComponents(url: url, resolvingAgainstBaseURL: false)!.queryItems!
        let challenge = fields.first { $0.name == "challenge" }!.value!
        let state = fields.first { $0.name == "state" }!.value!
        XCTAssertEqual(challenge.count, 43)
        XCTAssertEqual(state.count, 43)
        var callback = URLComponents(string: "\(scheme)://auth/callback")!
        callback.queryItems = [
          .init(name: "state", value: wrongState ? "wrong" : state),
          .init(name: "code", value: challenge + ":" + state + "+/&="),
        ]
        if let duplicate { callback.queryItems!.append(.init(name: duplicate, value: "duplicate")) }
        return .init(
          start: {
            completion(callback.url, nil)
            return true
          }, cancel: {})
      })
  }

  func testDesktopHandshakeVerifiesPKCEAndPersistsSession() async throws {
    let client = client()
    defer { client.signOut() }
    try await signIn().authenticate(client: client)
    XCTAssertEqual(client.vault.read(), "test-session")
    XCTAssertTrue(client.hasSession)
  }

  private func model(_ host: String, signIn: SignIn) -> AppModel {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [SignInProtocol.self]
    let suite = UUID().uuidString
    addTeardownBlock { UserDefaults().removePersistentDomain(forName: suite) }
    return AppModel(
      defaults: UserDefaults(suiteName: suite)!,
      configuredURL: "https://\(host)-\(UUID().uuidString).example.test",
      configuration: configuration, signIn: signIn)
  }

  func testSignInAsksWhoItIsAndNotMeIgnoresTheBrowserSession() async throws {
    var opened: [Bool] = []
    let model = model("success", signIn: signIn { opened.append($0) })
    defer { model.signOut() }
    await model.authenticate()
    XCTAssertEqual(model.identity?.user, "rasha")
    XCTAssertTrue(model.confirmingAccount)
    await model.signInAsSomeoneElse()
    XCTAssertEqual(opened, [false, true])
    XCTAssertTrue(model.confirmingAccount)
    model.signOut()
    XCTAssertFalse(model.confirmingAccount)
  }

  func testAddressWithoutQMExplainsItselfInsteadOfOpeningTheBrowser() async throws {
    for site in ["website", "homepage"] {
      let model = model(site, signIn: signIn { _ in XCTFail("The browser opened") })
      await model.authenticate()
      XCTAssertTrue(try XCTUnwrap(model.error).contains("no QM workspace at \(site)"))
      XCTAssertFalse(model.loading)
    }
  }

  func testWrongStateAndSchemeCannotCreateSession() async {
    for signIn in [
      signIn(wrongState: true), signIn(scheme: "qm"), signIn(duplicate: "state"),
      signIn(duplicate: "code"),
    ] {
      let client = client()
      do {
        try await signIn.authenticate(client: client)
        XCTFail("Invalid callback succeeded")
      } catch {}
      XCTAssertFalse(client.hasSession)
      XCTAssertNil(client.vault.read())
    }
  }

  func testMissingCookieAndMalformedResponseCannotCreateSession() async {
    for prefix in ["missing", "malformed"] {
      let client = client(prefix)
      do {
        try await signIn().authenticate(client: client)
        XCTFail("Invalid exchange succeeded")
      } catch {}
      XCTAssertFalse(client.hasSession)
      XCTAssertNil(client.vault.read())
    }
  }

  func testFailedRedemptionCannotClearAnotherSession() async throws {
    let client = client("unauthorized")
    defer { client.signOut() }
    try client.saveSession("existing-session")
    do {
      try await signIn().authenticate(client: client)
      XCTFail("Unauthorized exchange succeeded")
    } catch {}
    XCTAssertEqual(client.vault.read(), "existing-session")
    XCTAssertTrue(client.hasSession)
  }

  func testCancelDuringRedemptionCannotPersistSession() async throws {
    let client = client("held")
    let signIn = signIn()
    let task = Task { try await signIn.authenticate(client: client) }
    try await redemption(client)
    signIn.cancel()
    SignInProtocol.release(client.baseURL.host!)
    do {
      try await task.value
      XCTFail("Cancelled exchange succeeded")
    } catch is CancellationError {}
    XCTAssertFalse(client.hasSession)
    XCTAssertNil(client.vault.read())
  }

  func testSignOutDuringRedemptionCannotPersistSession() async throws {
    let client = client("held")
    let signIn = signIn()
    let task = Task { try await signIn.authenticate(client: client) }
    try await redemption(client)
    client.signOut()
    SignInProtocol.release(client.baseURL.host!)
    do {
      try await task.value
      XCTFail("Signed-out exchange succeeded")
    } catch is CancellationError {}
    XCTAssertFalse(client.hasSession)
    XCTAssertNil(client.vault.read())
  }
}
