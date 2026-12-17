import XCTest

@testable import QM

@MainActor
final class NativeAppPinsTests: XCTestCase {
  private let server = NativeRouteProtocol.Server()

  private func pins(_ ids: [String], error: String = "") -> String {
    let rows = ids.map {
      #"{"id":"p-\#($0)","appId":"\#($0)","title":"\#($0)","state":"ok","manage":true}"#
    }
    return #"{\#(error)"limit":2,"pins":[\#(rows.joined(separator: ","))]}"#
  }

  func testAFullPinListAsksWhichPinToReplaceAndThenSwapsIt() async {
    let model = AppPinsModel(
      client: server.client([
        "GET /api/app-pins": [.init(body: pins(["a", "b"]))],
        "PUT /api/app-pins/c": [
          .init(status: 409, body: pins(["a", "b"], error: #""error":"pin_limit","#)),
          .init(body: pins(["b", "c"])),
        ],
        "DELETE /api/app-pins/p-a": [.init(body: pins(["b"]))],
      ]))
    await model.load()
    XCTAssertNotNil(model.pin(for: "a"))

    await model.toggle(appId: "c", title: "Notes")

    XCTAssertEqual(model.replacing?.appId, "c")
    XCTAssertNil(model.error)
    XCTAssertEqual(model.pins.map(\.appId), ["a", "b"])
    await model.replace(model.pins[0])
    XCTAssertEqual(model.pins.map(\.appId), ["b", "c"])
    XCTAssertNil(model.replacing)
    XCTAssertEqual(
      server.calls.map(\.route).suffix(2), ["DELETE /api/app-pins/p-a", "PUT /api/app-pins/c"])
  }
}
