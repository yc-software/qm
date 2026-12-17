import XCTest

@MainActor
class QACase: XCTestCase {
  let app = XCUIApplication()
  var step = 0

  override func setUp() {
    continueAfterFailure = true
    app.launch()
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

  func openList() {
    let list = app.buttons["Conversations"]
    XCTAssertTrue(list.waitForExistence(timeout: 45), "signed-in shell with the Conversations button")
    list.tap()
    sleep(3)
  }
}

final class Smoke: QACase {
  func testSignedInShell() {
    shot("launch")
    openList()
    shot("conversation-list")
  }
}
