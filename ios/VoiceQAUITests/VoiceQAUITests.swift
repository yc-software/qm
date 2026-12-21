import XCTest

@MainActor
final class VoiceQAUITests: XCTestCase {
  let app = XCUIApplication()
  let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
  let safari = XCUIApplication(bundleIdentifier: "com.apple.SafariViewService")

  func mark(_ name: String) {
    print("VOICE_QA_T \(Date().timeIntervalSince1970) \(name)")
  }

  func check(_ name: String, _ ok: Bool, _ detail: String = "") {
    print("VOICE_QA_CHECK \(ok ? "PASS" : "FAIL") \(name) \(detail)")
  }

  func control(_ path: String) -> String {
    final class Box: @unchecked Sendable { var text = "" }
    let box = Box()
    let done = DispatchSemaphore(value: 0)
    URLSession.shared.dataTask(with: URL(string: "http://127.0.0.1:8942/" + path)!) { data, _, _ in
      box.text = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
      done.signal()
    }.resume()
    _ = done.wait(timeout: .now() + 30)
    return box.text
  }

  func status() -> [String: Any] {
    let text = control("status")
    return (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any] ?? [:]
  }

  func shot(_ name: String, tree: Bool = false) {
    mark("shot \(name)")
    _ = control("shot/\(name)")
    if tree {
      print("VOICE_QA_TREE_BEGIN \(name)\n\(app.debugDescription)\nVOICE_QA_TREE_END \(name)")
    }
  }

  func labelled(_ text: String, in root: XCUIApplication? = nil) -> XCUIElement {
    (root ?? app).descendants(matching: .any)
      .matching(NSPredicate(format: "label CONTAINS[c] %@", text)).firstMatch
  }

  func tapWhenReady(_ element: XCUIElement, _ timeout: TimeInterval) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      if element.exists && element.isHittable && element.isEnabled {
        element.tap()
        return true
      }
      Thread.sleep(forTimeInterval: 0.5)
    }
    return false
  }

  func signIn() -> Bool {
    let talk = app.buttons["Talk to QM"].firstMatch
    for attempt in 1...3 {
      if talk.waitForExistence(timeout: 8) { return true }
      let button = labelled("Sign in to QM")
      guard tapWhenReady(button, 30) else {
        shot("signin-missing-\(attempt)", tree: true)
        continue
      }
      mark("tapped sign in \(attempt)")
      let proceed = springboard.buttons["Continue"]
      if proceed.waitForExistence(timeout: 15) { proceed.tap() }
      let openButton = NSPredicate(
        format: "label BEGINSWITH 'Open QM' AND NOT (label CONTAINS '·')")
      let open = safari.buttons.matching(openButton).firstMatch
      let inApp = app.buttons.matching(openButton).firstMatch
      let deadline = Date().addingTimeInterval(40)
      while Date() < deadline {
        if open.exists {
          open.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
          break
        }
        if inApp.exists {
          inApp.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
          break
        }
        Thread.sleep(forTimeInterval: 0.5)
      }
      mark("tapped Open QM \(attempt)")
      if talk.waitForExistence(timeout: 40) { return true }
      shot("signin-attempt-\(attempt)", tree: true)
    }
    return talk.exists
  }

  func testTalkToQMHandsOffBothUtterances() throws {
    continueAfterFailure = true
    addUIInterruptionMonitor(withDescription: "permission") { alert in
      for label in ["Allow", "OK", "Allow While Using App"] where alert.buttons[label].exists {
        alert.buttons[label].tap()
        return true
      }
      return false
    }
    app.launch()
    mark("launched")
    let signedIn = signIn()
    check("signed in", signedIn)
    guard signedIn else { return }
    shot("01-signed-in")
    XCTAssertTrue(tapWhenReady(app.buttons["Talk to QM"].firstMatch, 20))
    let start = app.buttons["Start voice"].firstMatch
    let started = tapWhenReady(start, 60)
    check("tapped Start voice", started)
    mark("start voice tapped")
    guard started else {
      shot("02-no-start", tree: true)
      return
    }
    var replay = ""
    var shotListening = false
    var shotQuestion = false
    let deadline = Date().addingTimeInterval(120)
    while Date() < deadline {
      let now = status()
      replay = now["replay"] as? String ?? ""
      let sent = now["sent"] as? Int ?? 0
      if !shotListening && sent >= 2 {
        shotListening = true
        shot("02-call-connected")
      }
      if !shotQuestion && sent >= 15 {
        shotQuestion = true
        shot("03-question-answered-by-voice")
      }
      if replay == "done" || replay == "aborted" { break }
      if sent == 0 && labelled("Conversation ended").exists {
        shot("02-call-ended-before-connecting", tree: true)
        break
      }
      if app.state != .runningForeground {
        mark("QM left the foreground (state \(app.state.rawValue)); bringing it back")
        shot("02-foreground-lost")
        app.activate()
      }
      if labelled("Voice did not connect").exists || labelled("Voice connection").exists
        || labelled("could not start").exists
      {
        shot("02-voice-error", tree: true)
      }
      Thread.sleep(forTimeInterval: 1)
    }
    mark("replay \(replay)")
    check("replay reached the app", replay == "done", replay)
    let resultDeadline = Date().addingTimeInterval(60)
    var spoken = false
    while Date() < resultDeadline {
      let now = status()
      if (now["runs_done"] as? Int ?? 0) >= 1 && (now["client_events"] as? Int ?? 0) >= 4 {
        spoken = true
        break
      }
      Thread.sleep(forTimeInterval: 1)
    }
    check("run finished and result went back to the voice", spoken)
    Thread.sleep(forTimeInterval: 2)
    shot("04-voice-transcript", tree: true)
    _ = tapWhenReady(app.buttons["End voice"].firstMatch, 10)
    mark("ended voice")
    Thread.sleep(forTimeInterval: 2)
    XCTAssertTrue(tapWhenReady(app.buttons["Conversations"].firstMatch, 20))
    Thread.sleep(forTimeInterval: 2)
    shot("05-conversation-list", tree: true)
    let row = labelled("Canberra fun fact")
    let opened = tapWhenReady(row, 30)
    check("opened the voice conversation", opened)
    Thread.sleep(forTimeInterval: 4)
    shot("06-conversation", tree: true)
    let bubble = labelled("Thanks. Now ask QM")
    check("conversation shows the hand-off", bubble.waitForExistence(timeout: 20), bubble.label)
    if bubble.exists {
      print("VOICE_QA_BUBBLE_LABEL_BEGIN\n\(bubble.label)\nVOICE_QA_BUBBLE_LABEL_END")
    }
    Thread.sleep(forTimeInterval: 2)
    shot("07-conversation-final")
  }
}
