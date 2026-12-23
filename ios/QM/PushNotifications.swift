import UIKit
import UserNotifications

final class QMAppDelegate: NSObject, UIApplicationDelegate,
  @preconcurrency UNUserNotificationCenterDelegate
{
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

  func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification
  ) async -> UNNotificationPresentationOptions {
    let threadRef = notification.request.content.userInfo["threadRef"] as? String
    return threadRef != nil && threadRef == model.openThread ? [] : [.banner, .list, .sound]
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
  ) async {
    let alert = response.notification.request.content.userInfo
    guard let sessionID = alert["sessionId"] as? String else { return }
    await model.openNotified(sessionID, workspace: alert["workspace"] as? String)
  }
}

extension AppModel {
  func requestPushNotifications() async {
    do {
      guard
        try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
      else { return }
      UIApplication.shared.registerForRemoteNotifications()
    } catch { Log.background.failure("Requesting notification permission", error) }
  }

  func registerPushDevice(_ token: String) async {
    pushToken = token
    guard let client, canNotify else { return }
    do {
      let _: MutationReceipt = try await client.fetch(
        "api/push/device",
        body: [
          "token": token, "topic": Bundle.main.bundleIdentifier ?? "",
          "environment": Bundle.main.object(forInfoDictionaryKey: "QMAPSEnvironment") as? String
            ?? "",
          "workspace": client.baseURL.absoluteString,
        ], method: "PUT")
    } catch { Log.background.failure("Registering this device for notifications", error) }
  }

  func openNotified(_ sessionID: String, workspace: String? = nil) async {
    guard let client else { return }
    let mayHaveSent = { (origin: URL) in workspace == nil || workspace == origin.absoluteString }
    if client.hasSession, mayHaveSent(client.baseURL) {
      if let known = conversations.first(where: { $0.id == sessionID }) {
        notifiedConversation = known
        return
      }
      if let conversation = await notified(sessionID, client: client) {
        notifiedConversation = conversation
        return
      }
    }
    for account in accounts
    where account.id != client.vault.account && mayHaveSent(account.origin) {
      let other = savedClient(account)
      guard other.hasSession, let conversation = await notified(sessionID, client: other)
      else { continue }
      guard self.client === client else { return }
      switchAccount(account)
      await load()
      if self.client?.vault.account == account.id { notifiedConversation = conversation }
      return
    }
    let senders = accounts.filter { mayHaveSent($0.origin) }
    guard workspace != nil, self.client === client, let expired = senders.first,
      !senders.contains(where: { savedClient($0).hasSession })
    else { return }
    switchAccount(expired)
    error = QMError.signedOut.localizedDescription
  }

  private func notified(_ sessionID: String, client: APIClient) async -> Conversation? {
    do {
      let response: ConversationUpdate = try await client.fetch(
        "api/sessions/row", query: [.init(name: "id", value: sessionID)])
      return response.session
    } catch {
      Log.background.failure("Opening a notified conversation", error)
      return nil
    }
  }
}
