import XCTest

@testable import QM

final class NativeMentionTextTests: XCTestCase {
  func testPickedMentionReplacesOnlyAStandaloneQuery() {
    XCTAssertEqual(NativeMentionText.query(in: "Ask @ja"), "ja")
    XCTAssertNil(NativeMentionText.query(in: "mail@ja"))
    XCTAssertEqual(NativeMentionText.inserting("Jane Doe", into: "Ask @ja"), "Ask @Jane Doe ")
  }

  @MainActor func testOnlyStandaloneMentionsOfPickedPeopleCount() {
    let mentions = NativeMentionModel(
      client: APIClient(baseURL: URL(string: "https://mentions.example.test")!), user: "me")
    let carol = ChatMember(principalId: "c", displayName: "Carol")
    let smith = ChatMember(principalId: "cs", displayName: "Carol Smith")
    mentions.pick(carol)
    mentions.pick(smith)
    XCTAssertEqual(mentions.mentioned("(@Carol Smith) and @Carol"), [smith, carol])
    XCTAssertEqual(mentions.mentioned("x@Carol, @Carols"), [])
  }
}
