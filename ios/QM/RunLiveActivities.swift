import ActivityKit
import Foundation

@MainActor
protocol RunActivityCenter {
  var threads: [String] { get }
  func start(_ attributes: RunActivityAttributes) throws -> AsyncStream<String>?
  func end(_ threadRef: String) async
}

struct SystemRunActivities: RunActivityCenter {
  var threads: [String] {
    Activity<RunActivityAttributes>.activities
      .filter { $0.activityState == .active || $0.activityState == .stale }
      .map(\.attributes.threadRef)
  }

  func start(_ attributes: RunActivityAttributes) throws -> AsyncStream<String>? {
    RunLiveActivities.note(
      "start \(attributes.threadRef) enabled=\(ActivityAuthorizationInfo().areActivitiesEnabled)")
    guard ActivityAuthorizationInfo().areActivitiesEnabled else { return nil }
    let finished = Activity<RunActivityAttributes>.activities
      .filter { $0.attributes.threadRef == attributes.threadRef }
      .map(\.id)
    Task {
      for activity in Activity<RunActivityAttributes>.activities
      where finished.contains(activity.id) {
        await activity.end(nil, dismissalPolicy: .immediate)
      }
    }
    let activity = try Activity.request(
      attributes: attributes, content: .init(state: .init(phase: .working), staleDate: nil),
      pushType: RunLiveActivities.drivesLocally ? nil : .token)
    return AsyncStream { tokens in
      let forwarding = Task {
        for await token in activity.pushTokenUpdates {
          tokens.yield(token.map { String(format: "%02x", $0) }.joined())
        }
      }
      let ending = Task {
        for await state in activity.activityStateUpdates
        where state == .ended || state == .dismissed {
          break
        }
        forwarding.cancel()
        tokens.finish()
      }
      tokens.onTermination = { _ in
        forwarding.cancel()
        ending.cancel()
      }
    }
  }

  func end(_ threadRef: String) async {
    for activity in Activity<RunActivityAttributes>.activities
    where activity.attributes.threadRef == threadRef {
      await activity.end(nil, dismissalPolicy: .immediate)
    }
  }
}

@MainActor
final class RunLiveActivities {
  private let center: any RunActivityCenter
  private var sending: Set<String> = []
  private var sessions: [String: String] = [:]
  private var tokens: [String: String] = [:]
  private var registered: [String: String] = [:]

  init(center: any RunActivityCenter = SystemRunActivities()) { self.center = center }

  func begin(threadRef: String, title: String, client: APIClient) {
    sending.insert(threadRef)
    guard !center.threads.contains(threadRef) else { return }
    do {
      guard let updates = try center.start(.init(threadRef: threadRef, title: title)) else {
        return
      }
      Task {
        for await token in updates {
          tokens[threadRef] = token
          await register(threadRef, client: client)
        }
        forget(threadRef, client: client)
      }
    } catch {
      RunLiveActivities.note("start failed: \(error)")
      Log.background.failure("Starting a Live Activity", error)
    }
  }

  func sent(_ conversation: Conversation, working: Bool, client: APIClient) async {
    let threadRef = conversation.threadRef
    guard working else {
      sending.remove(threadRef)
      return await center.end(threadRef)
    }
    guard conversation.localOnly != true else { return }
    sending.remove(threadRef)
    sessions[threadRef] = conversation.id
    await register(threadRef, client: client)
  }

  func endIdle(client: APIClient) async {
    for threadRef in center.threads where !sending.contains(threadRef) {
      do {
        let row: ConversationUpdate = try await client.fetch(
          "api/sessions/row", query: [.init(name: "threadRef", value: threadRef)])
        if row.session.working != true, row.session.awaitingInput != true {
          await center.end(threadRef)
        }
      } catch { Log.background.failure("Checking a Live Activity's conversation", error) }
    }
  }

  func endAll(client: APIClient) {
    for threadRef in registered.keys { forget(threadRef, client: client) }
    let threads = center.threads
    Task { for threadRef in threads { await center.end(threadRef) } }
  }

  private func register(_ threadRef: String, client: APIClient) async {
    guard let token = tokens[threadRef], let sessionID = sessions[threadRef],
      registered[threadRef] != token
    else { return }
    registered[threadRef] = token
    do {
      let _: MutationReceipt = try await client.fetch(
        "api/push/activity",
        body: AppModel.pushApp.merging(["token": token, "sessionId": sessionID]) { $1 },
        method: "PUT")
    } catch { Log.background.failure("Registering a Live Activity", error) }
  }

  private func forget(_ threadRef: String, client: APIClient) {
    tokens[threadRef] = nil
    sessions[threadRef] = nil
    guard let token = registered.removeValue(forKey: threadRef) else { return }
    client.sendDetached(
      "api/push/activity", query: [.init(name: "token", value: token)], method: "DELETE")
  }
}

extension AppModel {
  func beginRunActivity(_ conversation: Conversation, prompt: String) {
    RunLiveActivities.note("begin \(conversation.threadRef) client=\(client != nil)")
    guard let client,
      RunLiveActivities.drivesLocally || identity?.permissions?.contains("push") == true
    else { return }
    runActivities.begin(
      threadRef: conversation.threadRef, title: conversation.title ?? prompt, client: client)
  }

  func runActivitySent(_ conversation: Conversation, working: Bool) async {
    guard let client else { return }
    await runActivities.sent(conversation, working: working, client: client)
  }

  func endIdleRunActivities() async {
    guard let client, client.hasSession else { return }
    await runActivities.endIdle(client: client)
  }

  func openNotified(threadRef: String) async {
    if let known = conversations.first(where: { $0.threadRef == threadRef }) {
      notifiedConversation = known
      return
    }
    guard let client else { return }
    do {
      let response: ConversationUpdate = try await client.fetch(
        "api/sessions/row", query: [.init(name: "threadRef", value: threadRef)])
      notifiedConversation = response.session
    } catch { Log.background.failure("Opening a Live Activity's conversation", error) }
  }
}

/// Personal-team QA only: these builds have no APNs environment, so the app stands in for the
/// server's pushes and keeps a small log the Mac can read back.
extension RunLiveActivities {
  static let drivesLocally =
    (Bundle.main.object(forInfoDictionaryKey: "QMAPSEnvironment") as? String ?? "").isEmpty

  static func note(_ line: String) {
    guard drivesLocally,
      let folder = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
    else { return }
    let file = folder.appending(path: "live-activity.log")
    let entry = Data("\(Date().formatted(.iso8601)) \(line)\n".utf8)
    if let handle = try? FileHandle(forWritingTo: file) {
      _ = try? handle.seekToEnd()
      try? handle.write(contentsOf: entry)
      try? handle.close()
    } else {
      try? entry.write(to: file)
    }
  }

  static func show(_ threadRef: String, _ state: RunActivityAttributes.ContentState) {
    guard drivesLocally else { return }
    Task {
      for activity in Activity<RunActivityAttributes>.activities
      where activity.attributes.threadRef == threadRef && activity.activityState == .active {
        note("show \(threadRef) \(state.phase.rawValue) \(state.label)")
        let content = ActivityContent(state: state, staleDate: nil)
        if state.phase == .done {
          await activity.end(content, dismissalPolicy: .after(.now + 120))
        } else {
          await activity.update(content)
        }
      }
    }
  }
}
