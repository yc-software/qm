import XCTest

final class PR5024: QACase {
  func test01WorkspaceGrid() {
    start()
    openMore()
    shot("workspace-grid")
    scrollDown()
    shot("workspace-grid-lower")
  }

  func test02Crons() {
    start()
    guard openTile("Crons") else { return }
    shot("crons-list")
    scrollDown(4)
    shot("crons-list-bottom")
    scrollUp(6)
    for tab in ["Shared", "Archived"] where segment(tab, timeout: 2) {
      shot("crons-tab-\(tab.lowercased())")
    }
    segment("Yours", timeout: 2)
    let search = app.searchFields.firstMatch
    if !search.exists { app.swipeDown() }
    if search.waitForExistence(timeout: 3) {
      search.tap()
      search.typeText("daily")
      pause(2)
      shot("crons-search-daily")
      if app.buttons["Cancel"].exists { app.buttons["Cancel"].tap() }
      pause(1.5)
    }
    guard openFirstRow() else { return }
    shot("cron-detail")
    scrollDown()
    shot("cron-detail-lower")
    scrollDown(2)
    shot("cron-detail-bottom")
    scrollUp(4)
    if tapFirst(["Edit", "Edit task and schedule"], timeout: 3) {
      pause(2)
      shot("cron-editor")
      scrollDown()
      shot("cron-editor-lower")
      dismissSheet()
    }
  }

  func test03Webhooks() {
    start()
    guard openTile("Webhooks") else { return }
    shot("webhooks-list")
    if openFirstRow() {
      shot("webhook-detail")
      scrollDown()
      shot("webhook-detail-lower")
      scrollUp(3)
      if tap("Edit", timeout: 3) {
        shot("webhook-editor")
        dismissSheet()
      }
      back()
    }
    if tap("New webhook", timeout: 3) {
      shot("webhook-new")
      scrollDown()
      shot("webhook-new-lower")
      dismissSheet()
    }
  }

  func test04Loops() {
    start()
    guard openTile("Loops") else { return }
    shot("loops-list")
    guard openFirstRow() else { return }
    shot("loop-detail")
    scrollDown()
    shot("loop-detail-lower")
    scrollDown(2)
    shot("loop-detail-bottom")
  }

  func test05Contexts() {
    start()
    guard openTile("Contexts") else { return }
    shot("contexts-active")
    if segment("Everything") { shot("contexts-everything") }
    let channel = app.cells.matching(pred("label CONTAINS %@", "#")).firstMatch
    if channel.exists {
      press(channel)
    } else if !openFirstRow(1) {
      return
    }
    pause(2)
    shot("context-detail")
    var tries = 0
    while !app.staticTexts["Agent behavior"].exists, tries < 6 {
      scrollDown()
      tries += 1
    }
    shot("context-agent-behavior")
    scrollDown()
    shot("context-agent-behavior-lower")
    scrollUp(8)
    for tile in ["Crons", "Webhooks"] {
      if let target = find(tile, timeout: 2) {
        press(target)
        shot("context-\(tile.lowercased())")
        back()
      }
    }
  }

  func test06SettingsSpend() {
    start()
    guard openTile("Settings") else { return }
    shot("settings")
    guard tap("My spend", timeout: 4) else { return }
    pause(3)
    shot("spend-7d")
    if segment("30d", timeout: 2) {
      pause(3)
      shot("spend-30d")
    }
    scrollDown()
    shot("spend-lower")
  }

  func test07Keychain() {
    start()
    guard openTile("Keychain") else { return }
    shot("keychain")
    scrollDown()
    shot("keychain-lower")
    scrollUp(3)
    if openFirstRow() {
      shot("keychain-detail")
      scrollDown()
      shot("keychain-detail-lower")
    }
  }

  func test08Skills() {
    start()
    guard openTile("Skills") else { return }
    shot("skills")
    scrollDown(5)
    shot("skills-bottom")
    scrollUp(8)
    if tap("Show skills from", timeout: 3) {
      shot("skills-scope-picker")
      dismissMenu()
    }
  }

  func test09Apps() {
    start()
    guard openTile("Apps") else { return }
    shot("apps")
    if openFirstRow() {
      shot("app-detail")
      scrollDown()
      shot("app-detail-lower")
      scrollDown(2)
      shot("app-detail-bottom")
    }
  }

  func test10Files() {
    start()
    guard openTile("Files") else { return }
    pause(2)
    shot("files")
    scrollDown(6)
    pause(2)
    shot("files-scrolled")
    scrollDown(6)
    pause(2)
    shot("files-scrolled-more")
  }

  func test11Inbox() {
    start()
    guard openTile("Inbox") else { return }
    pause(2)
    shot("inbox-open")
    for tab in ["Handled", "Sent"] where segment(tab, timeout: 2) {
      shot("inbox-\(tab.lowercased())")
    }
    segment("Open", timeout: 2)
    if let filter = find(prefix: "Email filter", timeout: 3) {
      press(filter)
      shot("inbox-email-filter-menu")
      if let people = find(prefix: "People", timeout: 2) {
        press(people)
        pause(2)
        shot("inbox-filter-people")
      } else {
        dismissMenu()
      }
    }
  }
}
