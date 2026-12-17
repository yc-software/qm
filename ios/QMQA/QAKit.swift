import XCTest

@MainActor
class QACase: XCTestCase {
  var app: XCUIApplication!
  var step = 0

  func start(_ name: String = "launch") {
    continueAfterFailure = true
    app = XCUIApplication()
    app.launch()
    let ready = waitSignedIn()
    shot(name)
    XCTAssertTrue(ready, "signed-in shell")
  }

  func shot(_ name: String) {
    step += 1
    let image = XCUIScreen.main.screenshot()
    let attachment = XCTAttachment(screenshot: image)
    attachment.name = String(format: "%02d-%@", step, name)
    attachment.lifetime = .keepAlways
    add(attachment)
    let tree = XCTAttachment(string: app.debugDescription)
    tree.name = String(format: "%02d-%@-tree", step, name)
    tree.lifetime = .keepAlways
    add(tree)
  }

  func burst(_ name: String, count: Int = 20, interval: Double = 0.15) {
    step += 1
    for index in 0..<count {
      let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
      attachment.name = String(format: "%02d-%@-f%02d", step, name, index)
      attachment.lifetime = .keepAlways
      add(attachment)
      Thread.sleep(forTimeInterval: interval)
    }
  }

  func note(_ text: String) {
    let attachment = XCTAttachment(string: text)
    attachment.name = String(format: "%02d-note", step)
    attachment.lifetime = .keepAlways
    add(attachment)
  }

  func pause(_ seconds: Double) {
    Thread.sleep(forTimeInterval: seconds)
  }

  var any: XCUIElementQuery { app.descendants(matching: .any) }

  func pred(_ format: String, _ value: String) -> NSPredicate {
    NSPredicate(format: format, value)
  }

  @discardableResult
  func waitSignedIn(_ timeout: Double = 75) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      if app.textViews["composer"].exists || app.buttons["Conversations"].exists
        || app.buttons["More"].exists || app.buttons["Account and settings"].exists
      {
        pause(2)
        return true
      }
      if any["signIn"].exists { return false }
      pause(1)
    }
    return false
  }

  func element(_ label: String) -> XCUIElement? {
    for candidate in [
      app.buttons[label], app.cells[label], app.links[label], app.staticTexts[label],
      any[label],
    ] where candidate.exists {
      return candidate
    }
    return nil
  }

  func find(_ label: String, timeout: Double = 8) -> XCUIElement? {
    let deadline = Date().addingTimeInterval(timeout)
    repeat {
      if let found = element(label) { return found }
      pause(0.5)
    } while Date() < deadline
    return nil
  }

  func find(prefix: String, timeout: Double = 8) -> XCUIElement? {
    let deadline = Date().addingTimeInterval(timeout)
    repeat {
      for query in [app.buttons, app.cells, app.staticTexts, any] {
        let match = query.matching(pred("label BEGINSWITH[c] %@", prefix)).firstMatch
        if match.exists { return match }
      }
      pause(0.5)
    } while Date() < deadline
    return nil
  }

  func find(containing text: String, timeout: Double = 8) -> XCUIElement? {
    let deadline = Date().addingTimeInterval(timeout)
    repeat {
      for query in [app.buttons, app.cells, app.staticTexts] {
        let match = query.matching(pred("label CONTAINS[c] %@", text)).firstMatch
        if match.exists { return match }
      }
      pause(0.5)
    } while Date() < deadline
    return nil
  }

  func reveal(_ target: XCUIElement) {
    var tries = 0
    while target.exists, !target.isHittable, tries < 8 {
      app.swipeUp()
      pause(0.6)
      tries += 1
    }
  }

  func press(_ target: XCUIElement) {
    reveal(target)
    if target.isHittable {
      target.tap()
    } else {
      target.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }
    pause(1.5)
  }

  @discardableResult
  func tap(_ label: String, timeout: Double = 8) -> Bool {
    guard let target = find(label, timeout: timeout) else {
      note("missing: \(label)")
      return false
    }
    press(target)
    return true
  }

  @discardableResult
  func tap(prefix: String, timeout: Double = 8) -> Bool {
    guard let target = find(prefix: prefix, timeout: timeout) else {
      note("missing prefix: \(prefix)")
      return false
    }
    press(target)
    return true
  }

  @discardableResult
  func segment(_ prefix: String, timeout: Double = 3) -> Bool {
    let match = app.segmentedControls.buttons.matching(pred("label BEGINSWITH[c] %@", prefix))
      .firstMatch
    guard match.waitForExistence(timeout: timeout) else {
      note("no segment: \(prefix)")
      return false
    }
    match.tap()
    pause(2)
    return true
  }

  @discardableResult
  func tapFirst(_ labels: [String], timeout: Double = 6) -> Bool {
    for label in labels where find(label, timeout: timeout) != nil {
      return tap(label, timeout: 1)
    }
    note("missing all of: \(labels.joined(separator: " | "))")
    return false
  }

  func back() {
    var button = app.navigationBars.buttons["BackButton"].firstMatch
    if !button.exists { button = app.navigationBars.buttons.element(boundBy: 0) }
    if button.exists, button.isHittable {
      button.tap()
      pause(1.5)
    }
  }

  func dismissSheet() {
    for label in ["Cancel", "Done", "Close"] {
      let button = app.buttons[label]
      if button.exists, button.isHittable {
        button.tap()
        pause(1.5)
        if app.buttons["Discard"].exists { app.buttons["Discard"].tap() }
        pause(1)
        return
      }
    }
    app.swipeDown(velocity: .fast)
    pause(1.5)
  }

  func dismissMenu() {
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.06)).tap()
    pause(1)
  }

  func scrollDown(_ times: Int = 1) {
    for _ in 0..<times {
      app.swipeUp()
      pause(0.8)
    }
  }

  func scrollUp(_ times: Int = 1) {
    for _ in 0..<times {
      app.swipeDown()
      pause(0.8)
    }
  }

  func dismissKeyboard() {
    let button = app.buttons["Dismiss keyboard"]
    if button.exists, button.isHittable {
      button.tap()
      pause(1)
    }
    if app.keyboards.count > 0 {
      let composer = app.textViews["composer"]
      if composer.exists { composer.swipeDown() }
      pause(1)
    }
  }

  var drawerOpen: Bool {
    let close = app.buttons["closeConversationDrawer"]
    return close.exists && close.isHittable
  }

  func openList() {
    dismissKeyboard()
    if drawerOpen { return }
    let nav = app.buttons["Conversations"]
    if nav.waitForExistence(timeout: 10), nav.isHittable {
      nav.tap()
    } else {
      let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.02, dy: 0.5))
      from.press(
        forDuration: 0.05,
        thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)))
    }
    pause(2.5)
    XCTAssertTrue(drawerOpen || app.buttons["Search"].exists, "conversation list open")
  }

  func closeList() {
    if drawerOpen {
      app.buttons["closeConversationDrawer"].tap()
      pause(1.5)
    }
  }

  func openMore() {
    dismissKeyboard()
    closeList()
    let more = app.buttons["More"]
    if more.waitForExistence(timeout: 10) { more.tap() }
    pause(2)
    var tries = 0
    while !onMoreRoot, app.navigationBars.buttons["BackButton"].exists, tries < 4 {
      back()
      tries += 1
    }
  }

  var onMoreRoot: Bool {
    app.navigationBars["Your Workspace"].exists || app.staticTexts["Your Workspace"].exists
  }

  @discardableResult
  func openTile(_ title: String) -> Bool {
    openMore()
    guard let tile = find(title, timeout: 6) else {
      note("no tile: \(title)")
      return false
    }
    press(tile)
    pause(2.5)
    return true
  }

  static let risky = [
    "Connect", "Reconnect", "Disconnect", "Revoke", "Delete", "Archive", "Remove", "Run now",
    "Fire now", "Pause", "Turn on", "Decline", "Approve", "Send", "Share",
  ]

  var listRows: [XCUIElement] {
    let list = app.collectionViews.firstMatch
    let scope: XCUIElement = list.exists ? list : app
    return scope.cells.allElementsBoundByIndex.filter { cell in
      guard cell.exists, cell.isHittable else { return false }
      if cell.segmentedControls.count > 0 || cell.searchFields.count > 0
        || cell.textFields.count > 0 || cell.switches.count > 0
      {
        return false
      }
      let label = cell.label
      for skip in ["Show ", "Hide ", "Load more", "Try again", "Retry", "Clear "] + QACase.risky
      where label.hasPrefix(skip) {
        return false
      }
      let riskyButtons = cell.buttons.matching(NSPredicate(format: "label IN %@", QACase.risky as NSArray))
      return riskyButtons.count == 0
    }
  }

  @discardableResult
  func openFirstRow(_ index: Int = 0) -> Bool {
    let rows = listRows
    let title = app.navigationBars.firstMatch.identifier
    var position = index
    while position < min(rows.count, index + 3) {
      rows[position].tap()
      pause(2.5)
      if app.navigationBars.firstMatch.identifier != title || app.sheets.count > 0 { return true }
      position += 1
    }
    note("no list row opened from \(index)")
    return false
  }

  func newChat() {
    dismissKeyboard()
    closeList()
    let button = app.buttons["New chat"]
    if button.waitForExistence(timeout: 10) { button.tap() }
    pause(2)
    _ = app.textViews["composer"].waitForExistence(timeout: 15)
  }

  func typeIn(_ text: String) {
    let composer = app.textViews["composer"]
    guard composer.waitForExistence(timeout: 15) else {
      note("no composer")
      return
    }
    composer.tap()
    pause(0.8)
    composer.typeText(text)
    pause(0.8)
  }

  func clearComposer() {
    let composer = app.textViews["composer"]
    guard composer.exists else { return }
    composer.tap()
    let length = ((composer.value as? String) ?? "").count + 4
    composer.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: length))
    pause(1)
  }

  func send(_ text: String) {
    typeIn(text)
    let button = app.buttons["Send message"]
    if button.waitForExistence(timeout: 5) {
      button.tap()
    } else {
      note("no Send message button")
    }
    pause(2)
  }

  var running: Bool {
    app.buttons["Stop response"].exists || app.buttons["Stopping response"].exists
      || any["streamingResponse"].exists
  }

  @discardableResult
  func waitIdle(_ timeout: Double = 180, declineApprovals: Bool = true) -> Bool {
    let started = Date()
    while Date().timeIntervalSince(started) < 25, !running { pause(1) }
    let deadline = started.addingTimeInterval(timeout)
    var quiet = 0
    while Date() < deadline {
      if any["approvalCard"].exists {
        shot("approval-card")
        if declineApprovals, any["approvalDecline"].exists {
          any["approvalDecline"].firstMatch.tap()
          pause(2)
        } else {
          return false
        }
      }
      quiet = running ? 0 : quiet + 1
      if quiet >= 3 { return true }
      pause(1)
    }
    note("still running after \(Int(timeout))s")
    return false
  }

  func stopRun() -> Bool {
    for label in ["Stop response"] {
      let button = app.buttons[label].firstMatch
      if button.waitForExistence(timeout: 20) {
        button.tap()
        return true
      }
    }
    note("no Stop button")
    return false
  }

  func row(_ prefix: String = "QA parity") -> XCUIElement? {
    let match = app.buttons.matching(pred("label BEGINSWITH[c] %@", prefix)).firstMatch
    return match.exists ? match : nil
  }

  var selectedRow: XCUIElement? {
    let match = app.buttons.matching(NSPredicate(format: "selected == true")).firstMatch
    return match.exists ? match : nil
  }

  func rowMenu(_ target: XCUIElement) {
    reveal(target)
    target.press(forDuration: 1.3)
    pause(1.2)
  }

  func rename(_ target: XCUIElement, to title: String) {
    rowMenu(target)
    guard tap("Rename", timeout: 3) else {
      dismissMenu()
      return
    }
    let field = app.alerts.textFields.firstMatch
    guard field.waitForExistence(timeout: 5) else { return }
    field.tap()
    let length = ((field.value as? String) ?? "").count + 4
    field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: length))
    field.typeText(title)
    app.alerts.buttons["Save"].tap()
    pause(2)
  }

  func tagCurrentChat(_ title: String) {
    openList()
    if let selected = selectedRow, !selected.label.lowercased().hasPrefix("qa parity") {
      rename(selected, to: title)
    }
    closeList()
  }

  func archiveQAChats() {
    openList()
    var archived = 0
    while archived < 8, let target = row() {
      rowMenu(target)
      if !tap("Archive", timeout: 3) {
        dismissMenu()
        break
      }
      archived += 1
      pause(1.5)
    }
    note("archived \(archived) QA chats")
    closeList()
  }
}

final class Smoke: QACase {
  func testSignedInShell() {
    start()
    openList()
    shot("conversation-list")
    closeList()
    shot("list-closed")
    openMore()
    shot("more")
  }
}
