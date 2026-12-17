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
    struct Connection: Decodable, Hashable {
      let service: String
      let title: String
      let url: String
    }
    struct Setup: Decodable, Hashable {
      let kind: String
      let toolkit: String
      let name: String
      let callId: String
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
    var stopped: String? = nil
    var stoppedAfter: String? = nil
    var worked: String? = nil
    var connections: [Connection]? = nil
    var setups: [Setup]? = nil
    var modelConnect: Bool? = nil
    var continuing: String? = nil
    var via: String? = nil
    var earlier: [String]? = nil
    var reactions: [Reaction]? = nil
    var timestamp: Double? = nil
    var approved: Bool? = nil
    var verdict: String? = nil
    var what: String? = nil
    var expired: Bool? = nil
    var covers: String? = nil
    var action: String? = nil
    var label: String? = nil
    var reason: String? = nil
    var mail: SubagentMail? = nil
    var playgrounds: [NativePlayground]? = nil
  }

  struct Tool: Decodable {
    let label: String
    let icon: String
    let state: String
  }

  struct Viewer: Encodable, Hashable {
    static let anonymous = Viewer(slack: false, readOnly: true, user: nil, origin: nil)
    let slack: Bool
    let readOnly: Bool
    let user: String?
    let origin: String?
  }

  static let shared = NativeTranscript()
  private static let concurrentTranscripts = 8
  private static let log = Logger(subsystem: "org.qm", category: "transcript")
  private final class Memo: NSObject {
    let value: Any
    init(_ value: Any) { self.value = value }
  }
  private let lock = NSLock()
  private let transcript: JSValue?
  private let rowsMemo = NSCache<NSString, Memo>()
  private let labels = NSCache<NSString, Memo>()

  private init() {
    rowsMemo.countLimit = Self.concurrentTranscripts
    labels.countLimit = 2048
    transcript = JSContext.bundled("transcript", log: Self.log) { context in
      let parseURL: @convention(block) (String) -> [String: Any]? = Self.parseURL
      context.setObject(parseURL, forKeyedSubscript: "parseURL" as NSString)
    }.objectForKeyedSubscript("transcript")
  }

  private static func parseURL(_ raw: String) -> [String: Any]? {
    guard let parts = URLComponents(string: raw), let scheme = parts.scheme?.lowercased(),
      let host = parts.host?.lowercased()
    else { return nil }
    let port = parts.port.flatMap { ["http": 80, "https": 443][scheme] == $0 ? nil : ":\($0)" }
    let params = (parts.percentEncodedQueryItems ?? []).map { item in
      let value = item.value?.replacingOccurrences(of: "+", with: " ")
      return (item.name.removingPercentEncoding ?? item.name, value?.removingPercentEncoding ?? "")
    }
    return [
      "origin": "\(scheme)://\(host)\(port ?? "")",
      "pathname": parts.percentEncodedPath.isEmpty ? "/" : parts.percentEncodedPath,
      "search": parts.percentEncodedQuery.map { "?\($0)" } ?? "",
      "username": parts.user ?? "", "password": parts.password ?? "",
      "params": Dictionary(params, uniquingKeysWith: { first, _ in first }),
    ]
  }

  func rows(_ items: [Item], viewer: Viewer) -> [Row] {
    let key = "\(viewer)" + items.map { String($0.sourceHash) }.joined(separator: ",")
    if let cached = rowsMemo.object(forKey: key as NSString)?.value as? [Row] { return cached }
    guard let viewerJSON = Self.encoded(viewer),
      let rows = decoded([Row].self, "rows", Self.json(items), viewerJSON)
    else { return [] }
    rowsMemo.setObject(Memo(rows), forKey: key as NSString)
    return rows
  }

  static func json(_ items: [Item]) -> String {
    "[" + items.compactMap(\.source).joined(separator: ",") + "]"
  }

  static func encoded<T: Encodable>(_ value: T) -> String? {
    do {
      return String(decoding: try JSONEncoder().encode(value), as: UTF8.self)
    } catch {
      log.error("Transcript input: \(String(describing: error), privacy: .public)")
      return nil
    }
  }

  func slackPlain(_ wire: String) -> String {
    memoized("slackPlain" + wire) { invoke("slackPlain", [wire]) } ?? wire
  }

  func thinking(_ text: String, live: Bool) -> NativeThinkingPresentation {
    memoized("thinking\(live)" + text) {
      decoded(NativeThinkingPresentation.self, "thinking", text, live)
    } ?? NativeThinkingPresentation(title: live ? "Thinking" : "Thought", body: text)
  }

  func thinkingLabel(live: Bool) -> String { thinking("", live: live).title }

  func worked(_ seconds: Double) -> String {
    memoized("worked\(seconds)") { invoke("worked", [seconds]) } ?? "Worked"
  }

  func tool(call: Item?, result: Item?, status: String, pending: Bool) -> Tool {
    let key = "tool\(call?.sourceHash ?? 0):\(result?.sourceHash ?? 0):\(status):\(pending)"
    return memoized(key) {
      decoded(Tool.self, "tool", Self.row(call: call, result: result, pending: pending), status)
    } ?? Tool(label: "Working", icon: "wrench", state: "ok")
  }

  func summary(_ rows: [(work: NativeWorkItem, active: Bool)], status: String) -> String {
    let calls = rows.map {
      (
        call: $0.work.entry.presentationRole == "tool_call" ? $0.work.entry : nil,
        result: $0.work.result, pending: $0.active
      )
    }
    let key =
      "summary\(status)"
      + calls.map { "\($0.call?.sourceHash ?? 0):\($0.result?.sourceHash ?? 0):\($0.pending)" }
      .joined(separator: ",")
    return memoized(key) {
      let json = calls.map { Self.row(call: $0.call, result: $0.result, pending: $0.pending) }
      return invoke("summary", ["[" + json.joined(separator: ",") + "]", status])
    } ?? "Thought"
  }

  private static func row(call: Item?, result: Item?, pending: Bool) -> String {
    "{\"call\":\(call?.source ?? "null"),\"result\":\(result?.source ?? "null"),\"pending\":\(pending)}"
  }

  func memoized<T>(_ key: String, _ make: () -> T?) -> T? {
    if let memo = labels.object(forKey: key as NSString), let cached = memo.value as? T {
      return cached
    }
    guard let value = make() else { return nil }
    labels.setObject(Memo(value), forKey: key as NSString)
    return value
  }

  func decoded<T: Decodable>(_ type: T.Type, _ method: String, _ arguments: Any...) -> T? {
    guard let output = invoke(method, arguments) else { return nil }
    do {
      return try JSONDecoder().decode(T.self, from: Data(output.utf8))
    } catch {
      Self.log.error(
        "Transcript \(method, privacy: .public) output: \(String(describing: error), privacy: .public)"
      )
      return nil
    }
  }

  func invoke(_ method: String, _ arguments: [Any]) -> String? {
    let value = lock.withLock { transcript?.invokeMethod(method, withArguments: arguments) }
    guard let value, value.isString else {
      Self.log.error("Transcript \(method, privacy: .public) returned no text")
      return nil
    }
    return value.toString()
  }
}

extension JSContext {
  static func bundled(
    _ name: String, log: Logger, prepare: (JSContext) -> Void = { _ in }
  ) -> JSContext {
    let context = JSContext()!
    context.exceptionHandler = { _, exception in
      let stack = exception?.objectForKeyedSubscript("stack")?.toString() ?? ""
      log.error(
        "\(name, privacy: .public).js: \(exception?.toString() ?? "unknown", privacy: .public) \(stack, privacy: .public)"
      )
    }
    prepare(context)
    do {
      guard let url = Bundle(for: NativeTranscript.self).url(forResource: name, withExtension: "js")
      else { throw QMError.message("\(name).js is missing from the app bundle") }
      context.evaluateScript(try String(contentsOf: url, encoding: .utf8), withSourceURL: url)
    } catch {
      log.error(
        "\(name, privacy: .public).js did not load: \(String(describing: error), privacy: .public)")
    }
    return context
  }
}
