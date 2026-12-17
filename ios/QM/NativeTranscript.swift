import Foundation
import JavaScriptCore
import os

final class NativeTranscript: @unchecked Sendable {
  struct Row: Decodable {
    struct File: Decodable {
      let name: String?
      let artifactId: String?
    }
    struct Reaction: Decodable {
      let emoji: String
      let people: [String]
    }
    let kind: String
    var seq: Int? = nil
    var at: Int? = nil
    var activity: [Int]? = nil
    var text: String? = nil
    var copy: String? = nil
    var speaker: String? = nil
    var speakerId: String? = nil
    var steered: Bool? = nil
    var ts: String? = nil
    var edited: Bool? = nil
    var deleted: Bool? = nil
    var files: [File]? = nil
    var stopped: Bool? = nil
    var continuing: String? = nil
    var via: String? = nil
    var earlier: [String]? = nil
    var reactions: [Reaction]? = nil
    var seconds: Double? = nil
    var timestamp: Double? = nil
    var approved: Bool? = nil
    var verdict: String? = nil
    var what: String? = nil
    var expired: Bool? = nil
    var covers: String? = nil
    var action: String? = nil
    var label: String? = nil
    var reason: String? = nil
  }

  struct Tool: Decodable {
    let label: String
    let icon: String
    let state: String
  }

  static let shared = NativeTranscript()
  private static let log = Logger(subsystem: "org.qm", category: "transcript")
  private final class Memo: NSObject {
    let value: Any
    init(_ value: Any) { self.value = value }
  }
  private let lock = NSLock()
  private let transcript: JSValue?
  private let memo = NSCache<NSString, Memo>()

  private init() {
    let context = JSContext()!
    context.exceptionHandler = { _, exception in
      let stack = exception?.objectForKeyedSubscript("stack")?.toString() ?? ""
      NativeTranscript.log.error(
        "Transcript bridge: \(exception?.toString() ?? "unknown", privacy: .public) \(stack, privacy: .public)"
      )
    }
    if let url = Bundle(for: NativeTranscript.self).url(
      forResource: "transcript", withExtension: "js"),
      let code = try? String(contentsOf: url, encoding: .utf8)
    {
      context.evaluateScript(code, withSourceURL: url)
    } else {
      Self.log.error("transcript.js is missing from the app bundle")
    }
    transcript = context.objectForKeyedSubscript("transcript")
  }

  func rows(_ items: [Item], slack: Bool) -> [Row] {
    let json = "[" + items.compactMap(\.source).joined(separator: ",") + "]"
    return decoded([Row].self, "rows", json, slack) ?? []
  }

  func slackPlain(_ wire: String) -> String {
    call("slackPlain", wire) ?? wire
  }

  func worked(_ seconds: Double) -> String {
    call("worked", seconds) ?? "Worked"
  }

  func tool(call: Item?, result: Item?, status: String, pending: Bool) -> Tool {
    decoded(Tool.self, "tool", Self.row(call: call, result: result, pending: pending), status)
      ?? Tool(label: "Working", icon: "wrench", state: "ok")
  }

  func summary(_ rows: [(work: NativeWorkItem, active: Bool)], status: String) -> String {
    let json = rows.map { row in
      Self.row(
        call: row.work.entry.presentationRole == "tool_call" ? row.work.entry : nil,
        result: row.work.result, pending: row.active)
    }
    return call("summary", "[" + json.joined(separator: ",") + "]", status) ?? "Thought"
  }

  private static func row(call: Item?, result: Item?, pending: Bool) -> String {
    "{\"call\":\(call?.source ?? "null"),\"result\":\(result?.source ?? "null"),\"pending\":\(pending)}"
  }

  private func decoded<T: Decodable>(_ type: T.Type, _ method: String, _ arguments: Any...) -> T? {
    let key = Self.key(method, arguments)
    if let cached = memo.object(forKey: key)?.value as? T { return cached }
    guard let output = invoke(method, arguments) else { return nil }
    do {
      let value = try JSONDecoder().decode(T.self, from: Data(output.utf8))
      memo.setObject(Memo(value), forKey: key)
      return value
    } catch {
      Self.log.error(
        "Transcript \(method, privacy: .public) output: \(String(describing: error), privacy: .public)"
      )
      return nil
    }
  }

  private func call(_ method: String, _ arguments: Any...) -> String? {
    let key = Self.key(method, arguments)
    if let cached = memo.object(forKey: key)?.value as? String { return cached }
    let output = invoke(method, arguments)
    if let output { memo.setObject(Memo(output), forKey: key) }
    return output
  }

  private func invoke(_ method: String, _ arguments: [Any]) -> String? {
    let value = lock.withLock { transcript?.invokeMethod(method, withArguments: arguments) }
    guard let value, value.isString else {
      Self.log.error("Transcript \(method, privacy: .public) returned no text")
      return nil
    }
    return value.toString()
  }

  private static func key(_ method: String, _ arguments: [Any]) -> NSString {
    ([method] + arguments.map { "\($0)" }).joined(separator: "\u{1F}") as NSString
  }
}
