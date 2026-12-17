import XCTest

final class PR5032: QACase {
  func waitRunning(_ timeout: Double = 25) {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline, !running { pause(0.5) }
  }

  func waitStreaming(_ timeout: Double = 90) -> Bool {
    let stream = any["streamingResponse"].firstMatch
    return stream.waitForExistence(timeout: timeout)
  }

  var jumpButton: XCUIElement {
    let identified = any["jumpToLatest"].firstMatch
    return identified.exists ? identified : app.buttons["Jump to latest message"].firstMatch
  }

  func test01StreamingAndJump() {
    start()
    newChat()
    send(
      "QA parity: run `ls /`, `uname -a` and `date` in your sandbox as three separate tool calls, then write a long Markdown reply (about 500 words) on sorting algorithms with a bulleted list, a 15-line python code block, and a 4-row table."
    )
    waitRunning()
    burst("step-line", count: 20)
    if waitStreaming() {
      pause(1)
      burst("stream-fade", count: 20)
      scrollUp(2)
      burst("jump-button-appears", count: 8)
      pause(3)
      shot("scrolled-up-mid-stream")
      let jump = jumpButton
      if jump.exists {
        jump.tap()
        burst("jump-tapped", count: 6)
      }
    } else {
      note("no streamingResponse seen")
    }
    waitIdle(240)
    shot("finished")
    scrollUp(2)
    shot("finished-scrolled-up")
    pause(1.5)
    shot("jump-button-idle")
    if jumpButton.exists {
      jumpButton.tap()
      pause(1)
    }
    send("QA parity: run `sleep 30` in your sandbox, then reply 'done'.")
    pause(6)
    typeIn("QA parity queued note")
    shot("queue-and-stop-style")
    clearComposer()
    shot("stop-button-style")
    waitIdle(120)
    tagCurrentChat("QA parity motion")
    archiveQAChats()
  }

  func test02EffortConfetti() {
    start()
    newChat()
    send("QA parity: reply with just 'ok'.")
    waitIdle(120)
    dismissKeyboard()
    guard tap(prefix: "Model and effort", timeout: 5) else {
      shot("no-model-button")
      return
    }
    pause(2)
    shot("model-list")
    let active = app.cells.containing(NSPredicate(format: "label == %@", "Selected")).firstMatch
    let selectedImage = app.images["Selected"].firstMatch
    if active.exists {
      press(active)
    } else if selectedImage.exists {
      press(selectedImage)
    } else {
      note("no active preset row")
    }
    pause(2)
    shot("effort-list")
    let list = app.collectionViews.firstMatch
    let rows = list.buttons.allElementsBoundByIndex.filter { $0.exists }
    let original = rows.first { $0.isSelected }
    if let top = rows.last {
      reveal(top)
      shot("effort-list-bottom")
      top.tap()
      burst("confetti", count: 10, interval: 0.1)
      shot("effort-top-picked")
      if let original, original.exists, original.label != top.label {
        reveal(original)
        original.tap()
        pause(1)
        shot("effort-restored")
      }
    }
    back()
    shot("model-list-after")
    tapFirst(["Close"], timeout: 2)
    tagCurrentChat("QA parity effort")
    archiveQAChats()
  }

  func test03ListGlide() {
    start()
    newChat()
    send("QA parity: reply with just 'ok'.")
    waitIdle(120)
    tagCurrentChat("QA parity glide")
    openList()
    shot("list")
    if let target = row() {
      rowMenu(target)
      if tap("Pin", timeout: 2) {
        burst("pin-glide", count: 10, interval: 0.05)
        if let pinned = row() {
          rowMenu(pinned)
          if tap("Unpin", timeout: 2) { burst("unpin-glide", count: 10, interval: 0.05) }
        }
      } else {
        dismissMenu()
      }
    }
    let header = app.buttons.matching(NSPredicate(format: "value == %@", "Expanded")).firstMatch
    if header.exists {
      header.tap()
      burst("section-collapse", count: 10, interval: 0.05)
      header.tap()
      burst("section-expand", count: 10, interval: 0.05)
    }
    if let more = find(prefix: "Show more", timeout: 2) {
      press(more)
      burst("show-more-glide", count: 8, interval: 0.05)
    }
    archiveQAChats()
  }
}
