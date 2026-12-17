import XCTest

final class PR5025: QACase {
  func testBots() {
    start()
    openMore()
    shot("workspace-grid")
    guard let tile = find("Bots", timeout: 4) else {
      scrollDown()
      shot("workspace-grid-no-bots")
      return
    }
    press(tile)
    pause(3)
    shot("bots-list")
    let firstName = listRows.first.map { $0.staticTexts.firstMatch.label } ?? ""
    let term = String(firstName.split(separator: " ").first ?? "")
    let search = app.searchFields.firstMatch
    if !search.exists { app.swipeDown() }
    if !term.isEmpty, search.waitForExistence(timeout: 3) {
      search.tap()
      search.typeText(term)
      pause(2)
      shot("bots-search-\(term)")
      if app.buttons["Cancel"].exists { app.buttons["Cancel"].tap() }
      pause(1.5)
    }
    guard openFirstRow() else { return }
    pause(2)
    shot("bot-detail")
    scrollDown()
    shot("bot-detail-lower")
    scrollUp(3)
    if tap("Edit description and instructions", timeout: 3) {
      shot("bot-editor")
      dismissSheet()
      shot("bot-editor-cancelled")
    }
    guard tap(prefix: "Chat with ", timeout: 4) else { return }
    pause(3)
    shot("bot-chat-opened")
    send("QA parity: who are you? Answer in one sentence and do not use any tools.")
    waitIdle(150)
    shot("bot-chat-reply")
    tagCurrentChat("QA parity bot chat")
    archiveQAChats()
    shot("cleanup")
  }
}
