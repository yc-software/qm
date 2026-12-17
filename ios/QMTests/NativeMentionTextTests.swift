import XCTest

@testable import QM

final class NativeMentionTextTests: XCTestCase {
  func testPickedMentionReplacesOnlyAStandaloneQuery() {
    XCTAssertEqual(NativeMentionText.query(in: "Ask @ja"), "ja")
    XCTAssertNil(NativeMentionText.query(in: "mail@ja"))
    XCTAssertEqual(NativeMentionText.inserting("Jane Doe", into: "Ask @ja"), "Ask @Jane Doe ")
  }
}
