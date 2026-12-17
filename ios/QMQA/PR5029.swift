import XCTest

final class PR5029: QACase {
  func menuAction(_ action: String, on target: XCUIElement, shotName: String? = nil) -> Bool {
    rowMenu(target)
    guard tap(action, timeout: 3) else {
      dismissMenu()
      return false
    }
    if let shotName { shot(shotName) }
    return true
  }

  func test01ListAndBrowser() {
    start()
    openList()
    shot("list-top")
    scrollDown()
    shot("list-page-2")
    scrollDown()
    shot("list-page-3")
    scrollUp(6)
    guard let browse = find("All conversations", timeout: 3) else {
      shot("no-browser-button")
      return
    }
    press(browse)
    pause(3)
    shot("browser-active")
    if segment("Waiting") { shot("browser-waiting") }
    if segment("Archived") { shot("browser-archived") }
    segment("Active")
    let search = app.searchFields.firstMatch
    if !search.exists { app.swipeDown() }
    if search.waitForExistence(timeout: 3) {
      search.tap()
      search.typeText("QA parity")
      pause(3)
      shot("browser-filter")
      if app.buttons["Cancel"].exists { app.buttons["Cancel"].tap() }
      pause(1.5)
    }
    scrollDown(6)
    if tap("Show more conversations", timeout: 2) {
      pause(3)
      shot("browser-show-more")
    }
    back()
    openList()
    if let plus = find(prefix: "Start a new chat in ", timeout: 3) {
      note("section plus: \(plus.label)")
      press(plus)
      pause(2)
      shot("section-new-chat-blank")
    }
  }

  func test02NewChatAndRowMenu() {
    start()
    newChat()
    send("QA parity: reply with just 'ok'.")
    waitIdle(120)
    shot("first-send-done")
    openList()
    shot("list-after-send")
    closeList()
    tagCurrentChat("QA parity list")
    let newChatButton = app.buttons["New chat"]
    if newChatButton.waitForExistence(timeout: 5) {
      dismissKeyboard()
      newChatButton.tap()
      pause(2)
    }
    shot("new-chat-again")
    openList()
    guard let chat = row() else {
      shot("no-qa-row")
      return
    }
    rowMenu(chat)
    shot("row-menu")
    dismissMenu()
    if let target = row(), menuAction("Pin", on: target, shotName: "pinned") {
      if let pinned = row() { _ = menuAction("Unpin", on: pinned, shotName: "unpinned") }
    }
    if let target = row() { _ = menuAction("Mark as unread", on: target, shotName: "marked-unread") }
    if let target = row() { _ = menuAction("Copy link", on: target) }
    if let target = row(), menuAction("Color", on: target, shotName: "color-menu") {
      if tap("Blue", timeout: 2) { shot("colored-blue") } else { dismissMenu() }
    }
    if let target = row(), menuAction("Share", on: target) {
      pause(2)
      shot("share-sheet")
      let close = app.buttons["Close"]
      if close.exists { close.tap() } else { app.swipeDown(velocity: .fast) }
      pause(2)
    }
    if let target = row() {
      press(target)
      pause(2)
      openList()
      if let selected = selectedRow {
        rename(selected, to: "   ")
        shot("renamed-to-spaces")
        if let current = selectedRow, menuAction("Refresh title", on: current) {
          pause(6)
          shot("refreshed-title")
        }
        if let current = selectedRow { rename(current, to: "QA parity list") }
        shot("renamed-back")
      }
    }
    if let target = row() {
      press(target)
      pause(2)
      openList()
      if let open = row(), menuAction("Archive", on: open) {
        pause(2)
        shot("archived-open-conversation")
        closeList()
        shot("main-after-archive")
      }
    }
    openList()
    if let browse = find("All conversations", timeout: 3) {
      press(browse)
      if segment("Archived") {
        shot("browser-archived-with-qa")
        if let archived = row(), menuAction("Unarchive", on: archived) {
          pause(2)
          shot("browser-after-unarchive")
        }
      }
      back()
    }
    archiveQAChats()
    shot("cleanup")
  }
}
