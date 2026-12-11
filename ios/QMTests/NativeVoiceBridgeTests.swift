import Foundation
import XCTest

@testable import QM

@MainActor
final class NativeVoiceBridgeTests: XCTestCase {
  func testTheSharedBridgeHandsOffOnlyTheSpokenWordsAndSpeaksTheResult() throws {
    let bridge = NativeVoiceBridge()
    let heard = try XCTUnwrap(
      JSONSerialization.jsonObject(
        with: Data(
          #"{"type":"session.input_transcript.delta","delta":"[breath] Check my mail","start_ms":0,"end_ms":500}"#
            .utf8)) as? [String: Any])
    XCTAssertEqual(bridge.receive(heard, now: 0), [])
    let handOff: [String: Any] = [
      "type": "session.delegation.created", "offset_ms": 500, "delegation": ["id": "d1"],
    ]
    guard case .submit(let text, let words, let delegation) = bridge.receive(handOff, now: 1).first
    else { return XCTFail("The hand-off was not submitted") }
    XCTAssertEqual(words, "Check my mail")
    XCTAssertTrue(text.contains("Check my mail") && text != words)
    XCTAssertEqual(delegation, "d1")
    bridge.started(run: "run1", delegation: "d1")
    XCTAssertEqual(bridge.activeRun, "run1")
    XCTAssertEqual(
      bridge.finish(run: "run1", status: "ok", reply: "Two new emails.", reason: nil),
      "Two new emails.")
    XCTAssertNil(bridge.activeRun)
    let sent = bridge.takeOutgoing(canSend: true)
    XCTAssertEqual(sent.last?["content"] as? String, "Two new emails.")
    XCTAssertEqual(sent.last?["delegation_id"] as? String, "d1")
    XCTAssertEqual(Set(sent.compactMap { $0["event_id"] as? String }).count, sent.count)
    XCTAssertTrue(
      NativeVoiceBridge.briefing([(user: true, text: "Hi")], working: true)?.contains("Hi") == true)
    XCTAssertFalse(NativeVoiceBridge.greeting.isEmpty)
  }
}
