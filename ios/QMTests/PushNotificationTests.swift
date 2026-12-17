import Foundation
import Testing

@testable import QM

@MainActor
struct PushNotificationTests {
  @Test func registersThisDeviceAndForgetsItOnSignOut() async throws {
    let server = NativeRouteProtocol.Server()
    server.reply("PUT /api/push/device", #"{"ok":true}"#)
    server.reply("DELETE /api/push/device", #"{"ok":true}"#)
    let model = AppModel(
      defaults: UserDefaults(suiteName: "push-\(server.host)")!,
      configuredURL: "https://\(server.host)", configuration: server.configuration)
    try #require(model.client).saveSession("token")
    model.identity = Identity(
      user: "test", personalScope: "personal:test", companyName: nil, displayName: nil,
      permissions: ["push"])

    await model.registerPushDevice("0a1b")
    let registration = try #require(server.calls(to: "PUT /api/push/device").first)
    #expect(registration.json["token"] as? String == "0a1b")
    #expect(registration.json["environment"] as? String == "development")

    model.signOut()
    for _ in 0..<500 where server.calls(to: "DELETE /api/push/device").isEmpty {
      try await Task.sleep(for: .milliseconds(10))
    }
    let removal = try #require(server.calls(to: "DELETE /api/push/device").first)
    #expect(removal.parameters["token"] == "0a1b")
    #expect(removal.headers["Cookie"] == "portal_session=token")
  }
}
