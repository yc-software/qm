@preconcurrency import WebRTC
import XCTest
import os

@testable import QM

@MainActor
final class NativeVoiceReconnectTests: XCTestCase {
  private let server = NativeRouteProtocol.Server()
  private let sessions = "POST /api/voice/sessions"
  private let reports = "POST /api/voice/reports"

  func testANetworkSwitchReconnectsTheCallAndTheReportSaysWhatHappened() async throws {
    let model = try await liveCall()
    model.transcript.appendResult("Earlier result")
    server.hold(sessions)
    model.linkChanged(.disconnected)
    XCTAssertTrue(model.connected)
    model.networkChanged("cellular")
    XCTAssertFalse(model.connected)
    XCTAssertEqual(model.status, "Reconnecting…")
    try await answer(model, session: 2)
    XCTAssertEqual(model.status, "")
    XCTAssertEqual(server.calls(to: sessions).map { $0.parameters["recipients"] }, ["", ""])
    XCTAssertTrue(
      (server.calls(to: sessions).last?.json["briefing"] as? String)?.contains("Check my mail")
        == true)
    model.finish()
    try await eventually { !self.server.calls(to: self.reports).isEmpty }
    let report = try XCTUnwrap(server.calls(to: reports).first).json
    XCTAssertEqual(report["outcome"] as? String, "ended")
    XCTAssertEqual(report["sessions"] as? [String], ["live_1", "live_2"])
    let events = (report["events"] as? [[String: Any]] ?? []).compactMap { event in
      (event["kind"] as? String).flatMap { kind in
        (event["value"] as? String).map { "\(kind) \($0)" }
      }
    }
    for expected in [
      "network wifi", "link connected", "link disconnected", "network cellular",
      "link reconnecting",
    ] {
      XCTAssertTrue(events.contains(expected), "\(expected) is missing from \(events)")
    }
  }

  func testARequestCutOffByTheDropIsSentAgainWithTheSameKeyAndItsResultArrives() async throws {
    let model = try await liveCall()
    server.hold("POST /api/turn")
    let sending = Task {
      await model.submit("Check my mail", delegation: "d1", revision: model.revision)
    }
    try await eventually { self.server.isHeld("POST /api/turn") }
    server.hold(sessions)
    model.linkChanged(.failed)
    sending.cancel()
    server.reply(
      "POST /api/turn", #"{"status":"ok","reply":"Two new emails."}"#)
    server.release("POST /api/turn")
    try await answer(model, session: 2)
    try await eventually { model.taskStatus == "Two new emails." }
    let keys = server.calls(to: "POST /api/turn").map { $0.json["idempotencyKey"] as? String }
    XCTAssertEqual(keys.count, 2)
    XCTAssertNotNil(keys[0])
    XCTAssertEqual(keys[0], keys[1])

    let lost = try XCTUnwrap(model.unheardResults.first).event
    server.hold(sessions)
    model.linkChanged(.failed)
    try await answer(model, session: 3)
    let again = try XCTUnwrap(model.unheardResults.first)
    XCTAssertEqual(again.text, "Two new emails.")
    XCTAssertNotEqual(again.event, lost)
    try deliver(
      ["type": "session.commentary.appended", "client_event_id": again.event], to: model)
    XCTAssertTrue(model.unheardResults.isEmpty)
    model.finish()
  }

  func testARequestIsSentAgainWithTheSameKeyWhenItsReplyIsLostWithTheNetwork() async throws {
    let model = try await liveCall()
    server.state.withLock {
      $0.replies["POST /api/turn"] = [
        .init(failure: .networkConnectionLost), .init(body: #"{"status":"ok","reply":"Done."}"#),
      ]
    }
    await model.submit("Check my mail", delegation: "d1", revision: model.revision)
    XCTAssertEqual(model.taskStatus, "Done.")
    let keys = server.calls(to: "POST /api/turn").map { $0.json["idempotencyKey"] as? String }
    XCTAssertEqual(keys.count, 2)
    XCTAssertEqual(keys[0], keys[1])
    model.finish()
  }

  func testAReconnectTriesAgainUntilQMAnswersAndReportsWhatWentWrong() async throws {
    let model = try await liveCall()
    server.reply(sessions, status: 503, #"{"message":"Voice could not connect."}"#)
    model.linkChanged(.failed)
    try await eventually { self.server.calls(to: self.sessions).count == 2 }
    server.hold(sessions)
    XCTAssertEqual(model.status, "Reconnecting…")
    try await answer(model, session: 2)
    model.finish()
    try await eventually { !self.server.calls(to: self.reports).isEmpty }
    let report = try XCTUnwrap(server.calls(to: reports).first).json
    let events = report["events"] as? [[String: Any]] ?? []
    XCTAssertTrue(events.contains { $0["value"] as? String == "Voice could not connect." })
  }

  private func liveCall() async throws -> NativeVoiceModel {
    server.reply("GET /api/runs/active", #"{"runId":null}"#)
    server.reply(reports, #"{"ok":true}"#)
    server.hold(sessions)
    let model = NativeVoiceModel(
      client: server.client(), conversation: nil, microphonePermission: { true },
      systemCall: {
        RTCAudioSession.sharedInstance().useManualAudio = true
        RTCAudioSession.sharedInstance().isAudioEnabled = false
      })
    model.available = true
    let starting = Task { await model.start() }
    try await answer(model, session: 1)
    await starting.value
    model.networkChanged("wifi")
    model.linkChanged(.connected)
    try deliver(
      [
        "type": "session.input_transcript.delta", "delta": "Check my mail", "start_ms": 0,
        "end_ms": 500,
      ], to: model)
    return model
  }

  private func answer(_ model: NativeVoiceModel, session: Int) async throws {
    try await eventually { self.server.isHeld(self.sessions) }
    let offer = try XCTUnwrap(server.calls(to: sessions).last?.json["sdp"] as? String)
    let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
    let configuration = RTCConfiguration()
    configuration.sdpSemantics = .unifiedPlan
    let factory = RTCPeerConnectionFactory()
    let peer = try XCTUnwrap(
      factory.peerConnection(with: configuration, constraints: constraints, delegate: nil))
    defer { peer.close() }
    try await peer.setRemoteDescription(RTCSessionDescription(type: .offer, sdp: offer))
    let sdp = try await peer.answer(for: constraints).sdp
    let body = try JSONSerialization.data(withJSONObject: [
      "session": ["id": "live_\(session)"], "transport": ["type": "webrtc", "sdp": sdp],
    ])
    server.reply(sessions, status: 201, String(decoding: body, as: UTF8.self))
    server.release(sessions)
    try await eventually { model.report?.sessions.count == session }
    try deliver(["type": "session.started"], to: model)
    XCTAssertTrue(model.connected)
  }

  private func deliver(_ event: [String: Any], to model: NativeVoiceModel) throws {
    model.receive(try JSONSerialization.data(withJSONObject: event))
  }
}
