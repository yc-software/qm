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
    var command: String? = nil
    var scope: String? = nil
    var action: String? = nil
    var label: String? = nil
    var reason: String? = nil
  }

  static let shared = NativeTranscript()
  private static let log = Logger(subsystem: "org.qm", category: "transcript")
  private let lock = NSLock()
  private let transcript: JSValue?

  private init() {
    let context = JSContext()!
    context.exceptionHandler = { _, exception in
      NativeTranscript.log.error(
        "Transcript bridge: \(exception?.toString() ?? "unknown", privacy: .public)")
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
    let output = lock.withLock {
      transcript?.invokeMethod("rows", withArguments: [json, slack])?.toString()
    }
    do {
      return try JSONDecoder().decode([Row].self, from: Data((output ?? "[]").utf8))
    } catch {
      Self.log.error("Transcript rows: \(error.localizedDescription, privacy: .public)")
      return []
    }
  }

  func worked(_ seconds: Double) -> String {
    lock.withLock { transcript?.invokeMethod("worked", withArguments: [seconds])?.toString() }
      ?? "Worked"
  }
}
