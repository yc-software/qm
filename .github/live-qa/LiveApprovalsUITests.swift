import XCTest

@MainActor
final class LiveApprovalsUITests: XCTestCase {
  let app = XCUIApplication()
  var any: XCUIElementQuery { app.descendants(matching: .any) }

  func step(_ name: String) {
    print("LIVE_T \(Date().timeIntervalSince1970) \(name)")
  }

  func ctl(_ path: String) -> String {
    final class Box: @unchecked Sendable { var text = "" }
    let box = Box()
    let done = DispatchSemaphore(value: 0)
    let url = URL(string: "http://127.0.0.1:8942/" + path)!
    URLSession.shared.dataTask(with: url) { data, _, _ in
      box.text = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
      done.signal()
    }.resume()
    _ = done.wait(timeout: .now() + 40)
    return box.text
  }

  func check(_ name: String, _ ok: Bool, _ detail: String = "") {
    print("LIVE_CHECK \(ok ? "PASS" : "FAIL") \(name) \(detail)")
  }

  func shot(_ name: String, tree: Bool = false) {
    step("shot \(name)")
    _ = ctl("shot/\(name)")
    if tree { print("LIVE_TREE_BEGIN \(name)\n\(app.debugDescription)\nLIVE_TREE_END \(name)") }
  }

  func pending() -> Int {
    let text = ctl("pending")
    step("pending \(text)")
    return Int(text.split(separator: " ").first ?? "-1") ?? -1
  }

  func waitPending(_ n: Int, _ timeout: TimeInterval) -> Int {
    let deadline = Date().addingTimeInterval(timeout)
    var last = pending()
    while last != n && Date() < deadline {
      Thread.sleep(forTimeInterval: 1)
      last = pending()
    }
    return last
  }

  var approveQuery: XCUIElementQuery {
    app.buttons.matching(
      NSPredicate(format: "identifier == 'approvalApprove' OR label == 'Approve once' OR label BEGINSWITH 'Approve all'"))
  }

  var declineQuery: XCUIElementQuery {
    app.buttons.matching(
      NSPredicate(format: "identifier == 'approvalDecline' OR label == 'Deny' OR label == 'Decline' OR label BEGINSWITH 'Decline all'"))
  }

  func firstHittable(_ q: XCUIElementQuery) -> XCUIElement? {
    for i in 0..<q.count {
      let e = q.element(boundBy: i)
      if e.exists && e.isHittable { return e }
    }
    return nil
  }

  func waitHittable(_ q: XCUIElementQuery, _ timeout: TimeInterval) -> XCUIElement? {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      if let e = firstHittable(q) { return e }
      Thread.sleep(forTimeInterval: 0.5)
    }
    return nil
  }

  func confirmIfAsked() {
    Thread.sleep(forTimeInterval: 0.8)
    shot("confirm-\(Int(Date().timeIntervalSince1970))", tree: true)
    let sheet = app.sheets.buttons["Approve once"].firstMatch
    let alert = app.alerts.buttons["Approve once"].firstMatch
    let dialog = app.buttons.matching(NSPredicate(format: "label == 'Approve once'"))
    Thread.sleep(forTimeInterval: 1)
    if sheet.exists && sheet.isHittable { step("confirm sheet"); sheet.tap(); return }
    if alert.exists && alert.isHittable { step("confirm alert"); alert.tap(); return }
    if dialog.count > 1, let e = firstHittable(dialog) { step("confirm dialog"); e.tap() }
  }

  func describe(_ e: XCUIElement) -> String {
    "id=\(e.identifier) label=\(e.label) frame=\(e.frame)"
  }

  func approveNow(_ tag: String) -> Bool {
    guard let e = waitHittable(approveQuery, 30) else {
      check("\(tag) approve control present", false)
      return false
    }
    step("tap approve \(describe(e))")
    e.tap()
    confirmIfAsked()
    return true
  }

  var composer: XCUIElement {
    let byId = any["composer"].firstMatch
    if byId.exists { return byId }
    return app.textViews.firstMatch.exists ? app.textViews.firstMatch : app.textFields.firstMatch
  }

  func focused(_ field: XCUIElement) -> Bool {
    (field.value(forKey: "hasKeyboardFocus") as? Bool) == true
  }

  func type(_ text: String) {
    let field = composer
    if !field.waitForExistence(timeout: 20) { check("composer exists", false); return }
    for attempt in 1...6 {
      field.tap()
      let deadline = Date().addingTimeInterval(2.5)
      while !focused(field) && Date() < deadline { Thread.sleep(forTimeInterval: 0.25) }
      if focused(field) { break }
      step("composer focus retry \(attempt)")
      Thread.sleep(forTimeInterval: 1)
    }
    if !focused(field) { check("composer took keyboard focus", false); return }
    field.typeText(text)
  }

  func tapSend(_ preferReply: Bool = false) {
    let reply = app.buttons["approvalDeclineSend"].firstMatch
    if preferReply && reply.exists && reply.isHittable {
      step("tap declineSend \(describe(reply))")
      reply.tap()
      return
    }
    let send = app.buttons.matching(NSPredicate(format: "label == 'Send message' OR label == 'Queue message'"))
    if let e = waitHittable(send, 10) {
      step("tap send \(describe(e))")
      e.tap()
    } else if reply.exists && reply.isHittable {
      step("tap declineSend(fallback) \(describe(reply))")
      reply.tap()
    } else {
      step("no send control; pressing return")
      composer.typeText("\n")
    }
  }

  func say(_ text: String) {
    type(text)
    tapSend()
    step("sent \(text)")
  }

  func labelsContaining(_ s: String) -> Int {
    any.matching(NSPredicate(format: "label CONTAINS %@", s)).count
  }

  func signIn() {
    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    let button = app.buttons.matching(NSPredicate(format: "identifier == 'signIn' OR label CONTAINS 'Sign in to QM'")).firstMatch
    if !button.waitForExistence(timeout: 20) {
      step("no sign-in button")
      return
    }
    shot("00-signin")
    button.tap()
    let cont = springboard.buttons["Continue"]
    if cont.waitForExistence(timeout: 15) { step("springboard continue"); cont.tap() }
    let openApp = app.webViews.buttons["Open QM"]
    let openAny = app.buttons["Open QM"]
    let openSb = springboard.webViews.buttons["Open QM"]
    let deadline = Date().addingTimeInterval(40)
    while Date() < deadline {
      for e in [openApp, openAny, openSb] where e.exists && e.isHittable {
        shot("01-open-qm")
        step("tap Open QM")
        e.tap()
        Thread.sleep(forTimeInterval: 3)
        return
      }
      Thread.sleep(forTimeInterval: 1)
    }
    shot("01-no-open-qm", tree: true)
  }

  func openChat() {
    for attempt in 1...6 {
      let retry = app.buttons["Try again"].firstMatch
      if composer.exists || !retry.exists { break }
      step("workspace unreachable; try again \(attempt)")
      retry.tap()
      Thread.sleep(forTimeInterval: 5)
    }
    if composer.waitForExistence(timeout: 15) { return }
    let new = app.buttons.matching(NSPredicate(format: "label == 'New chat' OR label == 'New conversation'")).firstMatch
    if new.waitForExistence(timeout: 10) {
      new.tap()
      step("tapped new chat")
    }
    _ = composer.waitForExistence(timeout: 15)
  }

  func openSubagents(_ name: String) {
    let q = any.matching(NSPredicate(format: "identifier BEGINSWITH 'agentShortcut-' OR identifier == 'agentDock'"))
    step("subagent elements \(q.count)")
    if let e = firstHittable(q) {
      step("tap subagents \(describe(e))")
      e.tap()
      Thread.sleep(forTimeInterval: 2)
      shot(name, tree: true)
      let back = app.buttons["BackButton"].firstMatch
      let close = app.buttons.matching(NSPredicate(format: "label == 'Close' OR label == 'Done'")).firstMatch
      for _ in 0..<3 where any["agentReadOnlyNotice"].exists || back.exists {
        if back.exists && back.isHittable { step("tap back"); back.tap() } else if close.exists && close.isHittable { close.tap() } else { break }
        Thread.sleep(forTimeInterval: 1.5)
      }
      check("returned to parent after opening the subagent", !any["agentReadOnlyNotice"].exists)
      Thread.sleep(forTimeInterval: 1.5)
      shot(name + "-closed")
    } else {
      shot(name + "-none", tree: true)
    }
  }

  func testLiveApprovals() throws {
    continueAfterFailure = true
    _ = ctl("mark/launch")
    let session = ctl("session")
    check("minted a portal session through the desktop sign-in endpoints", !session.isEmpty)
    if !session.isEmpty { app.launchEnvironment["QA_SESSION"] = session }
    app.launch()
    step("launched")
    signIn()
    openChat()
    shot("02-chat")
    check("signed in with composer", composer.exists)

    // C1: subagent asks; labelled in parent without reload; open subagents; reply leaves pending; approve once; parent stays.
    say("QA-SUB-A2 open the ferry agent")
    let c1 = waitHittable(approveQuery, 60)
    check("C1 child approval reached parent without reload", c1 != nil)
    Thread.sleep(forTimeInterval: 2)
    shot("c1-1-card", tree: true)
    check("C1 card names the subagent", labelsContaining("Ferry agent") > 0, "matches=\(labelsContaining("Ferry agent"))")
    check("C1 pending before", pending() == 1)
    openSubagents("c1-2-subagents")
    type("Just checking in.")
    shot("c1-3-draft")
    tapSend()
    Thread.sleep(forTimeInterval: 8)
    check("C1 typed reply leaves child pending", pending() == 1)
    shot("c1-4-after-reply")
    if approveNow("C1") {
      step("C1 approved")
      shot("c1-5-after-approve")
      check("C1 approvals cleared", waitPending(0, 20) == 0)
      for i in 1...4 {
        Thread.sleep(forTimeInterval: 4)
        shot("c1-6-follow-\(i)")
        step("nav titles \(app.navigationBars.allElementsBoundByIndex.map { $0.identifier })")
      }
      check("C1 card gone", firstHittable(approveQuery) == nil)
    }

    // C2: decline a child request.
    say("QA-SUB-D2 open the ferry agent")
    if let d = waitHittable(declineQuery, 60) {
      Thread.sleep(forTimeInterval: 1.5)
      shot("c2-1-card")
      step("tap decline \(describe(d))")
      d.tap()
      Thread.sleep(forTimeInterval: 1)
      let confirm = app.buttons.matching(NSPredicate(format: "label == 'Deny' OR label == 'Decline'"))
      if confirm.count > 1, let e = firstHittable(confirm) { e.tap() }
      check("C2 declined clears", waitPending(0, 20) == 0)
      shot("c2-2-after-decline")
    } else {
      check("C2 decline control present", false)
      shot("c2-1-no-decline", tree: true)
    }

    // C3: child pending, then the parent's own prompt raises its own approval: both shown once; decide; relaunch.
    say("QA-SUB-B2 open the ferry agent")
    _ = waitPending(1, 60)
    say("QA-OWN-X2 run yours")
    let both = waitPending(2, 60)
    check("C3 two pending (child + own)", both == 2, "pending=\(both)")
    Thread.sleep(forTimeInterval: 3)
    shot("c3-1-both", tree: true)
    let own = labelsContaining("OWN-X2")
    let child = labelsContaining("CHILD-B2")
    check("C3 own shown", own > 0, "own=\(own)")
    check("C3 child shown", child > 0, "child=\(child)")
    var guardN = 0
    while pending() > 0 && guardN < 4 {
      guardN += 1
      if !approveNow("C3") { break }
      Thread.sleep(forTimeInterval: 4)
      shot("c3-2-decided-\(guardN)")
    }
    check("C3 all decided", waitPending(0, 20) == 0)
    app.terminate()
    app.launch()
    step("relaunched")
    Thread.sleep(forTimeInterval: 5)
    shot("c3-3-relaunch")
    let row = app.cells.firstMatch
    if !composer.exists && row.exists { row.tap(); Thread.sleep(forTimeInterval: 3) }
    shot("c3-4-reopened")
    check("C3 nothing comes back after refresh", firstHittable(approveQuery) == nil && pending() == 0)
    openChat()

    // C4: own approval answered from the composer with an empty draft (send slot), then on-card while a draft is typed.
    say("QA-OWN-S2 run yours")
    if waitHittable(approveQuery, 60) != nil {
      Thread.sleep(forTimeInterval: 1.5)
      shot("c4-1-own-card", tree: true)
      _ = approveNow("C4a")
      check("C4a own approved from empty composer", waitPending(0, 20) == 0)
      shot("c4-2-after")
    } else { check("C4a own card", false) }
    say("QA-OWN-T2 run yours")
    if waitHittable(approveQuery, 60) != nil {
      type("draft stays here")
      Thread.sleep(forTimeInterval: 1)
      shot("c4-3-draft-card", tree: true)
      _ = approveNow("C4b")
      check("C4b own approved with draft typed", waitPending(0, 20) == 0)
      let value = (composer.value as? String) ?? ""
      check("C4b draft kept", value.contains("draft stays here"), "value=\(value)")
      shot("c4-4-after")
      tapSend()
      Thread.sleep(forTimeInterval: 4)
    } else { check("C4b own card", false) }

    // C5: multi-call card (own + child) approved together.
    say("QA-MIX-N2 open the ferry agent and run yours")
    let mixed = waitPending(2, 60)
    check("C5 two pending", mixed == 2, "pending=\(mixed)")
    Thread.sleep(forTimeInterval: 2)
    shot("c5-1-multi", tree: true)
    _ = approveNow("C5")
    var extra = 0
    while pending() > 0 && extra < 3 {
      extra += 1
      Thread.sleep(forTimeInterval: 2)
      if firstHittable(approveQuery) != nil { _ = approveNow("C5+\(extra)") }
    }
    check("C5 decided", waitPending(0, 20) == 0, "extraTaps=\(extra)")
    shot("c5-2-after")

    // C6: mixed, then "Decline, send reply": declines only the conversation's own request; child stays.
    say("QA-MIX-M2 open the ferry agent and run yours")
    _ = waitPending(2, 60)
    Thread.sleep(forTimeInterval: 2)
    type("Not now, skip yours.")
    Thread.sleep(forTimeInterval: 1)
    shot("c6-1-reply-draft", tree: true)
    tapSend(true)
    var reappeared = 0
    for i in 1...8 {
      Thread.sleep(forTimeInterval: 1.5)
      let own = labelsContaining("OWN-M2")
      let listed = ctl("pending")
      step("C6 during reply run \(i): ownOnScreen=\(own) server=\(listed)")
      if own > 0 || listed.contains("OWN-M2") { reappeared += 1 }
      if i == 2 { shot("c6-1b-during-run") }
    }
    check("C6 declined own card does not come back during the reply run", reappeared == 0, "reappeared=\(reappeared)")
    Thread.sleep(forTimeInterval: 4)
    check("C6 reply declined own only, child stays", pending() == 1)
    check("C6 own stays gone after the run", labelsContaining("OWN-M2") == 0 && !ctl("pending").contains("OWN-M2"))
    shot("c6-2-after-reply")

    // C7: with only the child pending, send a draft; child request stays; then approve it.
    say("Thanks, carry on.")
    Thread.sleep(forTimeInterval: 10)
    check("C7 child stays after a draft is sent", pending() == 1)
    shot("c7-1-after-send")
    _ = approveNow("C7")
    check("C7 child approved", waitPending(0, 20) == 0)
    Thread.sleep(forTimeInterval: 4)
    shot("c7-2-end")
    step("end")
  }
}
