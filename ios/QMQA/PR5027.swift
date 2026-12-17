import XCTest

final class PR5027: QACase {
  var conversationRows: [XCUIElement] {
    let list = app.collectionViews.firstMatch
    guard list.exists else { return [] }
    return list.buttons.allElementsBoundByIndex.filter { button in
      guard button.exists, button.isHittable else { return false }
      let value = (button.value as? String) ?? ""
      if value == "Expanded" || value == "Collapsed" { return false }
      let label = button.label
      for skip in ["Show ", "Start a new chat", "QA parity", "Load more", "New conversation"]
      where label.hasPrefix(skip) {
        return false
      }
      return !label.isEmpty
    }
  }

  func expandFirstWorkGroup() {
    let group = any.matching(pred("identifier BEGINSWITH %@", "activity-")).firstMatch
    if group.exists {
      press(group)
      shot("work-group-expanded")
    } else {
      note("no activity group on screen")
    }
  }

  func test01ExistingHistory() {
    start()
    for index in 0..<3 {
      openList()
      if index == 0 { shot("list") }
      let rows = conversationRows
      guard rows.count > index else { break }
      let label = rows[index].label
      note("opening row \(index): \(label)")
      rows[index].tap()
      pause(4)
      shot("conversation-\(index)-latest")
      expandFirstWorkGroup()
      scrollUp(3)
      shot("conversation-\(index)-earlier")
      scrollUp(4)
      shot("conversation-\(index)-earliest")
      expandFirstWorkGroup()
    }
  }

  func test02SlackConversation() {
    start()
    openList()
    let slack = app.collectionViews.firstMatch.buttons.matching(pred("label CONTAINS %@", ", Slack"))
      .firstMatch
    var tries = 0
    while !slack.exists, tries < 5 {
      scrollDown()
      tries += 1
    }
    guard slack.exists else {
      shot("no-slack-row")
      return
    }
    press(slack)
    pause(4)
    shot("slack-latest")
    scrollUp(3)
    shot("slack-earlier")
    scrollUp(4)
    shot("slack-earliest")
  }

  func test03NewTurn() {
    start()
    newChat()
    send(
      "QA parity: think briefly first, then in separate tool calls run `ls /` and `echo hi` in your sandbox, read /etc/hostname, run `cat /nonexistent-qa-parity` (expected to fail), then reply with a one-line python snippet, using **bold** for one word."
    )
    pause(8)
    shot("streaming")
    waitIdle(240)
    shot("finished-turn")
    expandFirstWorkGroup()
    scrollUp()
    shot("finished-turn-up")
    expandFirstWorkGroup()
    let reply = any.matching(pred("identifier BEGINSWITH %@", "message-")).allElementsBoundByIndex
      .last
    if let reply, reply.exists {
      reveal(reply)
      reply.press(forDuration: 1.3)
      pause(1.2)
      shot("reply-menu")
      if !tap("Copy message", timeout: 2) { dismissMenu() }
    }
    send("QA parity: run `sleep 90` in your sandbox in the foreground, then reply 'done'.")
    pause(12)
    _ = stopRun()
    waitIdle(90)
    shot("you-stopped")
    tagCurrentChat("QA parity transcript")
    archiveQAChats()
  }
}
