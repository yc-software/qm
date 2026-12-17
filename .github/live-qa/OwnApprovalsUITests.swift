import XCTest

extension LiveApprovalsUITests {
  func px(_ path: String) -> String {
    final class Box: @unchecked Sendable { var text = "" }
    let box = Box()
    let done = DispatchSemaphore(value: 0)
    URLSession.shared.dataTask(with: URL(string: "http://127.0.0.1:8944" + path)!) { data, _, _ in
      box.text = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
      done.signal()
    }.resume()
    _ = done.wait(timeout: .now() + 20)
    step("proxy \(path) -> \(box.text.prefix(160))")
    return box.text
  }

  func waitIdle(_ timeout: TimeInterval) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    var quiet = 0
    while Date() < deadline {
      quiet = ctl("busy") == "0" ? quiet + 1 : 0
      if quiet >= 3 { return true }
      Thread.sleep(forTimeInterval: 1)
    }
    return false
  }

  func cards(_ prefix: String) -> [XCUIElement] {
    let q = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "echo QA-RAN-" + prefix))
    return (0..<q.count).map { q.element(boundBy: $0) }.filter { $0.exists }
  }

  var sendButton: XCUIElement {
    app.buttons.matching(NSPredicate(format: "label == 'Send message' OR label == 'Queue message'")).firstMatch
  }

  func screenState(_ tag: String, own: String, child: String) -> (own: Int, child: Int, ownAbove: Bool, send: Bool) {
    let o = cards(own)
    let c = cards(child)
    let above = o.first.flatMap { a in c.first.map { a.frame.minY < $0.frame.minY } } ?? false
    let send = sendButton.exists && sendButton.isEnabled
    let titles = app.staticTexts.matching(NSPredicate(format: "label == 'Approval needed' OR label ENDSWITH 'needs your approval'"))
      .allElementsBoundByIndex.map { "\($0.label)@\(Int($0.frame.minY))" }
    step(
      "\(tag) screen: ownCards=\(o.count) childCards=\(c.count) ownAbove=\(above) sendEnabled=\(send) titles=\(titles) "
        + "ownTranscriptRows=\(labelsContaining("harmless OWN-\(own.dropFirst(4))"))")
    return (o.count, c.count, above, send)
  }

  func relaunchToForeground() {
    XCUIDevice.shared.press(.home)
    Thread.sleep(forTimeInterval: 3)
    app.activate()
    step("foregrounded")
    Thread.sleep(forTimeInterval: 8)
  }

  func approveAll(_ tag: String) {
    var n = 0
    while pending() > 0 && n < 5 {
      n += 1
      if !approveNow("\(tag)#\(n)") { break }
      Thread.sleep(forTimeInterval: 4)
      shot("\(tag)-approved-\(n)")
    }
    check("\(tag) nothing left pending", waitPending(0, 30) == 0)
  }

  func childCard(_ text: String, _ tag: String) -> Bool {
    say(text)
    let deadline = Date().addingTimeInterval(90)
    while Date() < deadline && cards("CHILD-" + tag).isEmpty { Thread.sleep(forTimeInterval: 1) }
    let ok = !cards("CHILD-" + tag).isEmpty
    check("\(tag) subagent card on screen", ok)
    check("\(tag) server idle", waitIdle(60))
    Thread.sleep(forTimeInterval: 2)
    return ok
  }

  func lostResponse(kind: String, tag: String, readsAtResend: String, name: String) {
    let own = "OWN-" + tag
    let child = "CHILD-P" + tag
    guard childCard("QA-SUB-P\(tag) open the ferry agent", "P" + tag) else { return }
    shot("\(name)-1-subagent-card", tree: true)
    _ = screenState("\(name)-1", own: own, child: child)

    _ = px("/drop?method=POST&path=/api/turn")
    _ = px("/reads?mode=hold")
    say("QA-\(kind)-\(tag) run yours")
    Thread.sleep(forTimeInterval: 3)
    shot("\(name)-2-response-lost", tree: true)
    let draft = (composer.value as? String) ?? ""
    check("\(name) draft kept after lost response", draft.contains("QA-\(kind)-\(tag)"), "value=\(draft)")

    let paused = waitPending(2, 60)
    check("\(name) server paused on own approval (2 pending)", paused == 2, "pending=\(paused)")
    check("\(name) server idle", waitIdle(60))
    shot("\(name)-3-server-paused", tree: true)
    let before = screenState("\(name)-3", own: own, child: child)
    check("\(name) app has not seen own approval yet", before.own == 0 && before.child == 1, "own=\(before.own) child=\(before.child)")
    check("\(name) send enabled before resend", before.send)

    _ = px("/reads?mode=\(readsAtResend)")
    tapSend()
    step("\(name) resent kept draft")
    Thread.sleep(forTimeInterval: 4)
    shot("\(name)-4-after-resend", tree: true)
    let after = screenState("\(name)-4", own: own, child: child)
    check("\(name) own card once after resend", after.own == 1, "own=\(after.own)")
    check("\(name) subagent card once after resend", after.child == 1, "child=\(after.child)")
    check("\(name) own above subagent", after.ownAbove)
    check("\(name) send disabled", !after.send)
    _ = px("/state")

    _ = px("/reads?mode=pass")
    Thread.sleep(forTimeInterval: 3)
    shot("\(name)-5-reads-released", tree: true)
    _ = screenState("\(name)-5", own: own, child: child)
    relaunchToForeground()
    shot("\(name)-6-refreshed", tree: true)
    let settled = screenState("\(name)-6", own: own, child: child)
    check("\(name) settled own once", settled.own == 1, "own=\(settled.own)")
    check("\(name) settled subagent once", settled.child == 1, "child=\(settled.child)")
    check("\(name) settled own above subagent", settled.ownAbove)
    approveAll(name)
    Thread.sleep(forTimeInterval: 4)
    shot("\(name)-7-done", tree: true)
    _ = screenState("\(name)-7", own: own, child: child)
  }

  @objc func testOwnApprovalsUnderLostResponse() throws {
    continueAfterFailure = true
    let session = ctl("session")
    check("minted a portal session", !session.isEmpty)
    if !session.isEmpty { app.launchEnvironment["QA_SESSION"] = session }
    app.launch()
    step("launched")
    signIn()
    openChat()
    shot("00-chat")
    check("signed in with composer", composer.exists)
    _ = px("/state")

    lostResponse(kind: "OWN", tag: "A1", readsAtResend: "hold", name: "s553")
    lostResponse(kind: "TALK", tag: "B1", readsAtResend: "fail", name: "s659")
    step("end")
  }
}
