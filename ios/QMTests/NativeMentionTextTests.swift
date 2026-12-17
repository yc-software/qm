import XCTest

@testable import QM

final class NativeMentionTextTests: XCTestCase {
  func testCompletedMentionIsWiredOnlyWhereItStandsAlone() {
    XCTAssertEqual(NativeMentionText.query(in: "Ask @ja"), "ja")
    XCTAssertNil(NativeMentionText.query(in: "mail@ja"))
    let draft = NativeMentionText.inserting("Jane Doe", into: "Ask @ja")
    XCTAssertEqual(draft, "Ask @Jane Doe ")
    let jane = ChatMember(principalId: "jane@example.com", displayName: "Jane Doe")
    XCTAssertEqual(
      NativeMentionText.wire(draft + "and x@Jane Doe", people: ["Jane Doe": jane]),
      "Ask <@jane@example.com|Jane Doe> and x@Jane Doe")
  }
}
