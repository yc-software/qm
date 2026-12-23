import Foundation
import Testing
import UserNotifications

@testable import QM

@MainActor
struct PushNotificationTests {
  @Test func registersThisDeviceAndForgetsItOnSignOut() async throws {
    let server = NativeRouteProtocol.Server()
    server.reply("PUT /api/push/device", #"{"ok":true}"#)
    server.reply("DELETE /api/push/device", #"{"ok":true}"#)
    let defaults = UserDefaults(suiteName: "push-\(server.host)")!
    let model = AppModel(
      defaults: defaults,
      configuredURL: "https://\(server.host)", configuration: server.configuration)
    let client = try #require(model.client)
    try client.saveSession("token")
    model.identity = Identity(
      user: "test", companyName: nil, displayName: nil, permissions: ["push"])

    await model.registerPushDevice("0a1b")
    #expect(server.calls.isEmpty)

    defaults.set(client.baseURL.absoluteString, forKey: AIConsent.key)
    await model.registerPushDevice("0a1b")
    let registration = try #require(server.calls(to: "PUT /api/push/device").first)
    #expect(registration.json["token"] as? String == "0a1b")
    #expect(registration.json["environment"] as? String == "development")
    #expect(registration.json["workspace"] as? String == "https://\(server.host)")

    model.signOut()
    for _ in 0..<500 where server.calls(to: "DELETE /api/push/device").isEmpty {
      try await Task.sleep(for: .milliseconds(10))
    }
    let removal = try #require(server.calls(to: "DELETE /api/push/device").first)
    #expect(removal.parameters["token"] == "0a1b")
    #expect(removal.headers["Cookie"] == "portal_session=token")
  }

  @Test func tappingANotificationFinishesOnTheMainThread() async throws {
    let coder = try NSKeyedUnarchiver(
      forReadingFrom: NSKeyedArchiver.archivedData(
        withRootObject: NSString(), requiringSecureCoding: true))
    let notification = try #require(UNNotification(coder: coder))
    let request = UNNotificationRequest(
      identifier: "alert", content: UNNotificationContent(), trigger: nil)
    notification.setValue(request, forKey: "request")
    let response = try #require(UNNotificationResponse(coder: coder))
    response.setValue(notification, forKey: "notification")

    let delegate: any UNUserNotificationCenterDelegate = QMAppDelegate()
    let onMainThread = await withCheckedContinuation { continuation in
      delegate.userNotificationCenter?(.current(), didReceive: response) {
        continuation.resume(returning: Thread.isMainThread)
      }
    }
    #expect(onMainThread)
  }
}
