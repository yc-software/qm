import Foundation
import Network
@preconcurrency import WebRTC

struct NativeVoiceReport {
  private let began = ProcessInfo.processInfo.systemUptime
  private var events: [[String: Any]] = []
  private var latest: [String: String] = [:]
  var sessions: [String] = []

  private var seconds: Double {
    ((ProcessInfo.processInfo.systemUptime - began) * 10).rounded() / 10
  }

  mutating func note(_ kind: String, _ value: String) {
    guard latest.updateValue(value, forKey: kind) != value else { return }
    events.append(["at": seconds, "kind": kind, "value": value])
  }

  func body(outcome: String, reason: String?) -> [String: Any] {
    var body: [String: Any] = [
      "outcome": outcome, "seconds": seconds, "sessions": sessions, "events": events,
    ]
    body["reason"] = reason
    return body
  }
}

extension NWPath {
  var voiceNetwork: String? {
    guard status == .satisfied else { return nil }
    if usesInterfaceType(.wifi) { return "wifi" }
    if usesInterfaceType(.cellular) { return "cellular" }
    if usesInterfaceType(.wiredEthernet) { return "wired" }
    return "other"
  }
}

extension RTCIceConnectionState {
  var reportName: String {
    switch self {
    case .new: "new"
    case .checking: "checking"
    case .connected: "connected"
    case .completed: "completed"
    case .failed: "failed"
    case .disconnected: "disconnected"
    case .closed: "closed"
    default: "unknown"
    }
  }
}

extension RTCIceCandidate {
  var isRelayed: Bool {
    let fields = sdp.split(separator: " ")
    guard let type = fields.firstIndex(of: "typ"), type + 1 < fields.endIndex else { return false }
    return fields[type + 1] == "relay"
  }
}
