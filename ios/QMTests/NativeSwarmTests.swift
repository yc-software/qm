import XCTest

@testable import QM

private let root = #"{"id":"root","depth":0,"state":"ready"}"#
private let workers =
  #"{"id":"worker-one","parentId":"root","depth":1,"state":"ready"},{"id":"worker-two","parentId":"root","depth":1,"state":"ready","control":"paused"},{"id":"worker-three","parentId":"worker-two","depth":2,"state":"reserved"}"#

@MainActor
final class NativeSwarmTests: XCTestCase {
  private typealias Reply = NativeRouteProtocol.Reply
  private let server = NativeRouteProtocol.Server()
  private let control = "POST /api/sessions/chat/swarm"

  private func swarm(
    _ list: Reply = Reply(body: #"{"id":"root","self":\#(root),"peers":[\#(root),\#(workers)]}"#),
    control reply: Reply = Reply(
      body: #"{"member":{"id":"worker-one","depth":1,"state":"ready"}}"#),
    holding: Set<String> = []
  ) throws -> SwarmModel {
    let client = server.client(
      ["GET /api/sessions/chat/swarm": [list], control: [reply]], holding: holding)
    try client.saveSession("test")
    return SwarmModel(client: client, sessionID: "chat")
  }

  private var swarmCalls: Int {
    server.calls.filter { $0.url.path == "/api/sessions/chat/swarm" }.count
  }

  private var controls: [[String: String]] {
    server.calls(to: control).compactMap {
      try? JSONSerialization.jsonObject(with: $0.body) as? [String: String]
    }.sorted { ($0["memberId"] ?? "") < ($1["memberId"] ?? "") }
  }

  func testWorkersLoadResolveInheritedStatusesAndControlMembers() async throws {
    let model = try swarm()
    defer { model.client.signOut() }
    await model.load()
    let swarm = try XCTUnwrap(model.view)
    XCTAssertEqual(swarm.ordered.map(\.id), ["root", "worker-one", "worker-two", "worker-three"])
    XCTAssertEqual(
      swarm.ordered.map { swarm.status(of: $0) }, ["active", "active", "paused", "paused"])
    XCTAssertEqual(swarm.ordered.map(swarm.canControl), [false, true, true, true])
    XCTAssertEqual(swarm.targets(for: "paused"), ["worker-one"])
    XCTAssertEqual(swarm.targets(for: "active"), ["worker-two"])
    XCTAssertEqual(swarm.targets(for: "stopped"), ["worker-one", "worker-two"])
    XCTAssertTrue(swarm.canControlAll)
    XCTAssertEqual(swarm.summary, "Swarm · 1 active · 2 paused")
    XCTAssertTrue(swarm.running)

    await model.control(["worker-one", "worker-two"], state: "paused")
    XCTAssertEqual(
      controls,
      ["worker-one", "worker-two"].map {
        ["action": "control", "memberId": $0, "state": "paused"]
      })
    XCTAssertEqual(swarmCalls, 4)
    XCTAssertNil(model.error)
    XCTAssertFalse(model.busy)
  }

  func testWithoutWorkersOrWithoutASwarmTheWorkerListIsHidden() async throws {
    let replies: [Reply] = [
      .init(body: #"{"id":"root","self":\#(root),"peers":[\#(root)]}"#),
      .init(status: 400, body: #"{"error":"swarm not found"}"#),
    ]
    for reply in replies {
      let model = try swarm(reply)
      defer { model.client.signOut() }
      let before = swarmCalls
      await model.load()
      XCTAssertNil(model.view, reply.body)
      XCTAssertNil(model.error, reply.body)
      XCTAssertEqual(swarmCalls - before, 1, reply.body)
    }
  }

  func testControllingSeveralWorkersSendsTheirRequestsTogetherAndReloadsOnce() async throws {
    let model = try swarm(holding: [control])
    defer { model.client.signOut() }
    let bothSent = expectation(description: "Both workers were sent their control")
    bothSent.expectedFulfillmentCount = 2
    server.state.withLock { $0.onCall = { if $0.hasPrefix("POST ") { bothSent.fulfill() } } }
    let controlling = Task { await model.control(["worker-one", "worker-two"], state: "stopped") }
    await fulfillment(of: [bothSent], timeout: 5)
    XCTAssertTrue(model.busy)
    server.release(control)
    await controlling.value

    XCTAssertEqual(controls.map { $0["memberId"] }, ["worker-one", "worker-two"])
    XCTAssertEqual(swarmCalls, 3)
    XCTAssertNotNil(model.view)
    XCTAssertNil(model.error)
    XCTAssertFalse(model.busy)
  }

  func testRefusedControlsReportHowManyFailedAndTheServersReason() async throws {
    let model = try swarm(
      control: .init(status: 400, body: #"{"error":"stopped workers cannot be resumed"}"#))
    defer { model.client.signOut() }
    await model.control(["worker-one", "worker-two"], state: "paused")
    XCTAssertEqual(
      model.error, "Could not update 2 of 2 workers. stopped workers cannot be resumed")
    XCTAssertEqual(swarmCalls, 3)
    XCTAssertNotNil(model.view)
    XCTAssertFalse(model.busy)
  }
}
