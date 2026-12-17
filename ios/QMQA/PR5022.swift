import XCTest

final class PR5022: QACase {
  func testDraftJoinsPersonalSection() {
    start()
    openList()
    shot("list-before-draft")
    newChat()
    typeIn("QA parity unsent draft")
    shot("draft-typed")
    openList()
    shot("list-with-draft")
    if let draft = find(prefix: "QA parity unsent draft", timeout: 3)
      ?? find(prefix: "New conversation", timeout: 1)
    {
      reveal(draft)
      shot("draft-row")
      press(draft)
      clearComposer()
      shot("draft-cleared")
    } else {
      note("no draft row")
      closeList()
      clearComposer()
    }
    openList()
    shot("list-after-clear")
    closeList()
    if openTile("Settings") {
      shot("settings")
      scrollDown()
      shot("settings-lower")
    }
  }
}
