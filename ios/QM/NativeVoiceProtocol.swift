import Foundation
import JavaScriptCore
import os

enum NativeVoiceAction: Equatable {
  case submit(text: String, delegation: String?)
  case steer(text: String, delegation: String?, remark: Bool)
}

@MainActor
final class NativeVoiceBridge {
  nonisolated private static let log = Logger(subsystem: "org.qm", category: "voice")
  private static let context: JSContext = {
    let context = JSContext()!
    context.exceptionHandler = { _, exception in
      NativeVoiceBridge.log.error(
        "Voice bridge: \(exception?.toString() ?? "unknown", privacy: .public)")
    }
    let randomUUID: @convention(block) () -> String = { UUID().uuidString.lowercased() }
    context.evaluateScript("globalThis.crypto = {}")
    context.objectForKeyedSubscript("crypto").setObject(
      randomUUID, forKeyedSubscript: "randomUUID" as NSString)
    let url = Bundle(for: NativeVoiceBridge.self).url(forResource: "voice", withExtension: "js")
    do {
      guard let url else { throw QMError.message("voice.js is missing from the app bundle") }
      context.evaluateScript(try String(contentsOf: url, encoding: .utf8), withSourceURL: url)
    } catch {
      log.error("Voice bridge did not load: \(error.localizedDescription, privacy: .public)")
    }
    return context
  }()
  private static var voice: JSValue { context.objectForKeyedSubscript("voice") }
  private let bridge: JSValue

  init() {
    bridge = Self.voice.invokeMethod("bridge", withArguments: [])
  }

  static func prompt(_ key: String) -> String {
    voice.forProperty("prompts").forProperty(key).toString()
  }
  static var greeting: String { prompt("greeting") }
  static var resumed: String { prompt("resumed") }
  static func missed(_ result: String) -> String {
    prompt("missed").replacingOccurrences(of: "{result}", with: result)
  }
  static var utteranceBreak: String { voice.forProperty("utteranceBreak").toString() }

  static func joinSpeech(_ before: String, _ next: String) -> String {
    voice.invokeMethod("joinSpeech", withArguments: [before, next]).flatMap(Self.string)
      ?? before + next
  }

  static func briefing(_ messages: [(user: Bool, text: String)], working: Bool) -> String? {
    let list = messages.map { ["user": $0.user, "text": $0.text] }
    return voice.invokeMethod("briefing", withArguments: [list, working]).flatMap(Self.string)
  }

  var activeRun: String? { Self.string(bridge.forProperty("activeRun")) }
  var newestEvent: String? {
    (bridge.forProperty("outgoing").toArray()?.last as? [String: Any])?["event_id"] as? String
  }
  func isLive(_ run: String) -> Bool { call("isLive", run).toBool() }

  func takeOutgoing(canSend: Bool) -> [[String: Any]] {
    call("takeOutgoing", canSend).toArray() as? [[String: Any]] ?? []
  }

  func event(_ type: String) -> [String: Any] {
    call("event", type).toDictionary() as? [String: Any] ?? ["type": type]
  }

  func receive(_ event: [String: Any], now: Double) -> [NativeVoiceAction] {
    actions(call("receive", event, now))
  }

  func tick(now: Double) -> [NativeVoiceAction] { actions(call("tick", now)) }
  func observe(run: String) { call("observe", run) }
  func started(run: String, delegation: String?) { call("started", run, delegation ?? NSNull()) }
  func steered(run: String, delegation: String?, remark: Bool) {
    call("steered", run, delegation ?? NSNull(), remark)
  }
  func say(_ text: String, delegation: String?) { call("say", text, delegation ?? NSNull()) }
  func unconfirmed(delegation: String?) { call("unconfirmed", delegation ?? NSNull()) }

  @discardableResult func finish(
    run: String?, delegation: String? = nil, status: String?, reply: String?, reason: String?
  ) -> String? {
    let outcome: [String: Any] = [
      "run": run ?? NSNull(), "delegation": delegation ?? NSNull(), "status": status ?? NSNull(),
      "reply": reply ?? NSNull(), "reason": reason ?? NSNull(),
    ]
    return Self.string(call("finish", outcome))
  }

  @discardableResult private func call(_ method: String, _ arguments: Any...) -> JSValue {
    bridge.invokeMethod(method, withArguments: arguments)
  }

  private func actions(_ value: JSValue) -> [NativeVoiceAction] {
    (value.toArray() as? [[String: Any]] ?? []).compactMap { action in
      guard let text = action["text"] as? String else {
        Self.log.error(
          "Voice bridge action dropped: \(String(describing: action), privacy: .public)")
        return nil
      }
      let delegation = action["delegation"] as? String
      let remark = action["remark"] as? Bool == true
      switch action["kind"] as? String {
      case "submit": return .submit(text: text, delegation: delegation)
      case "steer": return .steer(text: text, delegation: delegation, remark: remark)
      default: return nil
      }
    }
  }

  private static func string(_ value: JSValue) -> String? {
    value.isString ? value.toString() : nil
  }
}
