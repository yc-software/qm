import UIKit
import UserNotifications

final class QMAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
  let model = AppModel()

  func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    UNUserNotificationCenter.current().delegate = self
    return true
  }

  func application(
    _ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
  ) {
    let token = deviceToken.map { String(format: "%02x", $0) }.joined()
    Task { await model.registerPushDevice(token) }
  }

  func application(
    _ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error
  ) {
    Log.background.failure("Registering for push notifications", error)
  }

  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification
  ) async -> UNNotificationPresentationOptions {
    let threadRef = notification.request.content.userInfo["threadRef"] as? String
    return await presentation(threadRef: threadRef)
  }

  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
  ) async {
    guard let sessionID = response.notification.request.content.userInfo["sessionId"] as? String
    else { return }
    await openNotified(sessionID)
  }

  private func openNotified(_ sessionID: String) async {
    await model.openNotified(sessionID)
  }

  private func presentation(threadRef: String?) -> UNNotificationPresentationOptions {
    threadRef != nil && threadRef == model.openThread ? [] : [.banner, .list, .sound]
  }
}

extension AppModel {
  static var pushApp: [String: String] {
    [
      "topic": Bundle.main.bundleIdentifier ?? "",
      "environment": Bundle.main.object(forInfoDictionaryKey: "QMAPSEnvironment") as? String ?? "",
    ]
  }

  func requestPushNotifications() async {
    // Personal-team QA builds lack the Push Notifications entitlement.
    guard Bundle.main.object(forInfoDictionaryKey: "QMAPSEnvironment") as? String != "" else {
      return
    }
    do {
      guard
        try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
      else { return }
      UIApplication.shared.registerForRemoteNotifications()
    } catch { Log.background.failure("Requesting notification permission", error) }
  }

  func registerPushDevice(_ token: String) async {
    pushToken = token
    guard let client, identity?.permissions?.contains("push") == true else { return }
    do {
      let _: MutationReceipt = try await client.fetch(
        "api/push/device",
        body: Self.pushApp.merging(["token": token]) { $1 }, method: "PUT")
    } catch { Log.background.failure("Registering this device for notifications", error) }
  }

  func openNotified(_ sessionID: String) async {
    if let known = conversations.first(where: { $0.id == sessionID }) {
      notifiedConversation = known
      return
    }
    guard let client else { return }
    do {
      let response: ConversationUpdate = try await client.fetch(
        "api/sessions/row", query: [.init(name: "id", value: sessionID)])
      notifiedConversation = response.session
    } catch { Log.background.failure("Opening a notified conversation", error) }
  }
}
