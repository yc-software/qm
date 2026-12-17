import XCTest

final class PR5026: QACase {
  func test01TimerAndStop() {
    start()
    newChat()
    send("QA parity: run `sleep 45` in your sandbox in the foreground, then reply with just 'done'.")
    pause(12)
    shot("timer-early")
    pause(10)
    shot("timer-later")
    waitIdle(240)
    shot("timer-finished")
    send("QA parity: run `sleep 120` in your sandbox in the foreground, then reply 'done'.")
    pause(12)
    shot("before-stop")
    if stopRun() {
      shot("stopping-immediate")
      pause(2)
      shot("stopping-2s")
    }
    waitIdle(120)
    shot("stopped")
    if tap("Conversation controls", timeout: 3) {
      shot("controls-menu")
      dismissMenu()
    }
    tagCurrentChat("QA parity timer")
    archiveQAChats()
  }

  func test02FailedGroup() {
    start()
    newChat()
    send(
      "QA parity: run `cat /nonexistent/qa-parity.txt` once in your sandbox (it will fail), then reply with just 'missing'."
    )
    waitIdle(180)
    shot("failed-group")
    scrollUp()
    shot("failed-group-up")
    tagCurrentChat("QA parity failed step")
    archiveQAChats()
  }

  func test03BackgroundStrip() {
    start()
    newChat()
    send(
      "QA parity: start `sleep 240` as a background job (background:true), do not wait for it, and reply with just 'started'."
    )
    waitIdle(180)
    shot("background-strip")
    let strip = any["backgroundStrip"].firstMatch
    if strip.exists {
      press(strip)
      shot("background-work")
      back()
    } else if tap("Conversation controls", timeout: 3) {
      shot("controls-menu")
      if tap("All conversation tools", timeout: 2), tap("Background work", timeout: 3) {
        shot("background-work-tools")
      } else {
        dismissMenu()
      }
    }
    tagCurrentChat("QA parity background")
    archiveQAChats()
  }

  func test04RelaunchMidTurn() {
    start()
    newChat()
    send("QA parity: run `sleep 60` in your sandbox in the foreground, then reply 'done'.")
    pause(15)
    shot("mid-turn")
    tagCurrentChat("QA parity relaunch")
    app.terminate()
    pause(2)
    app.launch()
    waitSignedIn()
    shot("relaunched")
    openList()
    shot("relaunched-list")
    if let chat = row() {
      press(chat)
      pause(3)
      shot("reopened-mid-turn")
      pause(8)
      shot("reopened-later")
      waitIdle(120)
      shot("reopened-finished")
    }
    archiveQAChats()
  }

  func test05StandingApprovals() {
    start()
    guard openTile("Settings") else { return }
    shot("settings")
    if tap("Standing approvals", timeout: 4) {
      pause(3)
      shot("standing-approvals")
      scrollDown()
      shot("standing-approvals-lower")
    }
  }
}
