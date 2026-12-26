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
      let pending = safari.buttons.matching(
        NSPredicate(format: "label BEGINSWITH 'Open QM' AND NOT (label CONTAINS '·')")
      ).firstMatch
      if attempt > 1 && pending.exists {
        mark("sign-in page still up on attempt \(attempt); tapping Open QM again")
        pending.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        if talk.waitForExistence(timeout: 40) { return true }
        shot("signin-retap-\(attempt)", tree: true)
        continue
      }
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
    let start = app.buttons["Start voice"].firstMatch
    var started = false
    for attempt in 1...3 where !started {
      XCTAssertTrue(tapWhenReady(app.buttons["Talk to QM"].firstMatch, 20))
      mark("tapped Talk to QM \(attempt)")
      started = tapWhenReady(start, 20)
      if !started { shot("talk-no-start-\(attempt)", tree: true) }
    }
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
        _ = control("burst/03-handoff-during-call/24")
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
    _ = control("burst/06-opening-conversation/8")
    let opened = tapWhenReady(row, 30)
    check("opened the voice conversation", opened)
    let opening = Date().addingTimeInterval(8)
    var sample = 0
    while Date() < opening {
      report("opening-\(sample)", texts([question, request]))
      sample += 1
      Thread.sleep(forTimeInterval: 0.5)
    }
    shot("06-conversation", tree: true)
    let bubble = labelled("Thanks. Now ask QM")
    check("conversation shows the hand-off", bubble.waitForExistence(timeout: 20), bubble.label)
    if bubble.exists {
      print("VOICE_QA_BUBBLE_LABEL_BEGIN\n\(bubble.label)\nVOICE_QA_BUBBLE_LABEL_END")
    }
    Thread.sleep(forTimeInterval: 2)
    shot("07-conversation-final", tree: true)
    checkSpoken(expect)
    checkEcho(expect)
    checkTyped()
  }

  let question = "What's the capital of Australia?"
  let request = "Thanks. Now ask QM to draft a fun fact about Canberra"
  let echoWords = ["Echo check, first thing said.", "Echo check, second thing said."]
  let typedWords = ["Typed check, first paragraph.", "Typed check, second paragraph."]

  struct Seen: Codable {
    let label: String
    let identifier: String
    let x: Double
    let y: Double
    let width: Double
    let height: Double
  }

  struct Layout: Codable {
    var elements: [Seen] = []
    var shape = "absent"
    var gapPoints: Double?
    var pageRunPoints: Double?
    var bubbleColor: [Int]?
    var pageColor: [Int]?
    var gapColors: [[Int]]?
    var note = ""
  }

  func texts(_ needles: [String]) -> [Seen] {
    guard let root = try? app.snapshot() else { return [] }
    var found: [Seen] = []
    var stack: [any XCUIElementSnapshot] = [root]
    while let node = stack.popLast() {
      if node.elementType == .staticText, needles.contains(where: { node.label.contains($0) }) {
        let f = node.frame
        found.append(
          Seen(
            label: node.label, identifier: node.identifier, x: f.minX, y: f.minY, width: f.width,
            height: f.height))
      }
      stack.append(contentsOf: node.children)
    }
    return found.sorted { $0.y < $1.y }
  }

  func rgb(_ image: CGImage, _ x: Double, _ y: Double, _ scale: Double) -> [Int] {
    let px = Int((x * scale).rounded())
    let py = Int((y * scale).rounded())
    guard px >= 0, py >= 0, px < image.width, py < image.height,
      let one = image.cropping(to: CGRect(x: px, y: py, width: 1, height: 1))
    else { return [-1, -1, -1] }
    var data = [UInt8](repeating: 0, count: 4)
    let drawn = data.withUnsafeMutableBytes { buffer -> Bool in
      guard
        let context = CGContext(
          data: buffer.baseAddress, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4,
          space: CGColorSpaceCreateDeviceRGB(),
          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
      else { return false }
      context.draw(one, in: CGRect(x: 0, y: 0, width: 1, height: 1))
      return true
    }
    return drawn ? [Int(data[0]), Int(data[1]), Int(data[2])] : [-1, -1, -1]
  }

  func distance(_ a: [Int], _ b: [Int]) -> Int {
    zip(a, b).map { abs($0 - $1) }.reduce(0, +)
  }

  func layout(_ words: [String]) -> Layout {
    var result = Layout()
    let seen = texts(words)
    result.elements = seen
    let first = seen.first { $0.label.contains(words[0]) }
    let second = seen.last { $0.label.contains(words[1]) }
    guard let first, let second else {
      result.shape = seen.isEmpty ? "absent" : "partial"
      return result
    }
    if first.label.contains(words[1]) && seen.count == 1 {
      result.shape = first.label.contains("\n") ? "one element, line break in label" : "one element"
      return result
    }
    guard let image = XCUIScreen.main.screenshot().image.cgImage else {
      result.shape = "two elements, no screenshot"
      return result
    }
    let width = Double((try? app.snapshot().frame.width) ?? 0)
    let scale = width > 0 ? Double(image.width) / width : 3
    let top = first.y + first.height
    let bottom = second.y
    let column = max(first.x, second.x) + 4
    let page = rgb(image, 6, (top + bottom) / 2, scale)
    let bubble = rgb(image, first.x - 7, first.y + first.height / 2, scale)
    var colors: [[Int]] = []
    var run = 0
    var longest = 0
    var y = top
    while y < bottom {
      let color = rgb(image, column, y, scale)
      colors.append(color)
      if distance(color, page) < distance(color, bubble) {
        run += 1
        longest = max(longest, run)
      } else {
        run = 0
      }
      y += 1 / scale
    }
    result.gapPoints = bottom - top
    result.pageRunPoints = Double(longest) / scale
    result.bubbleColor = bubble
    result.pageColor = page
    result.gapColors = colors.count > 90 ? Array(colors.prefix(90)) : colors
    let onScreen = [first, second].allSatisfy { $0.x >= 0 && $0.x + $0.width <= width }
    if !onScreen || page.contains(-1) || bubble.contains(-1) || colors.contains([-1, -1, -1]) {
      result.shape = "two elements, not fully on screen"
    } else if distance(page, bubble) < 6 {
      result.shape = "two elements, bubble and page colours too close to tell"
    } else if Double(longest) / scale >= 3 {
      result.shape = "two bubbles"
    } else {
      result.shape = "one bubble, two paragraphs"
    }
    return result
  }

  @discardableResult
  func report(_ name: String, _ words: [String]) -> Layout {
    let found = layout(words)
    let data = (try? JSONEncoder().encode(found)) ?? Data()
    print(
      "VOICE_QA_LAYOUT \(Date().timeIntervalSince1970) \(name) \(String(decoding: data, as: UTF8.self))"
    )
    return found
  }

  func report(_ name: String, _ seen: [Seen]) {
    let data = (try? JSONEncoder().encode(seen)) ?? Data()
    print(
      "VOICE_QA_ELEMENTS \(Date().timeIntervalSince1970) \(name) \(String(decoding: data, as: UTF8.self))"
    )
  }

  var expect: [String: String] {
    (try? JSONSerialization.jsonObject(with: Data(control("expect").utf8))) as? [String: String]
      ?? [:]
  }

  func checkSpoken(_ expect: [String: String]) {
    let found = report("spoken-request", [question, request])
    if expect["app"] == "pr" && expect["fixture"] == "recorded" {
      check(
        "spoken request: two elements, one per utterance",
        found.elements.count == 2 && found.elements[0].label == question
          && found.elements[1].label == request, "\(found.elements.map(\.label))")
      check(
        "spoken request: drawn as two bubbles (pixels between them are page)",
        found.shape == "two bubbles", found.shape)
    } else {
      check(
        "spoken request: one element holding both on one line",
        found.shape == "one element", "\(found.shape) \(found.elements.map(\.label))")
    }
  }

  func checkEcho(_ expect: [String: String]) {
    _ = control("slow/40/10")
    _ = control("hold/6/12")
    _ = control("burst/08-echo/14")
    mark("inject spoken turn")
    let injected = control("inject")
    check(
      "echo: injected spoken turn accepted", injected.contains("runId"),
      String(injected.prefix(300)))
    var shapes: [String] = []
    var appeared = false
    let live = Date().addingTimeInterval(10)
    var n = 0
    while Date() < live {
      let found = report("echo-live-\(n)", echoWords)
      shapes.append(found.shape)
      appeared = appeared || found.shape != "absent"
      n += 1
      Thread.sleep(forTimeInterval: 0.3)
    }
    mark("echo: reopen the conversation")
    _ = control("hold/6/10")
    _ = tapWhenReady(app.buttons["New chat"].firstMatch, 10)
    Thread.sleep(forTimeInterval: 1.5)
    _ = control("burst/09-echo-reopen/14")
    _ = tapWhenReady(app.buttons["Conversations"].firstMatch, 10)
    Thread.sleep(forTimeInterval: 1)
    _ = tapWhenReady(labelled("Canberra fun fact"), 20)
    let reopen = Date().addingTimeInterval(14)
    n = 0
    while Date() < reopen {
      let found = report("echo-reopen-\(n)", echoWords)
      shapes.append(found.shape)
      appeared = appeared || found.shape != "absent"
      n += 1
      Thread.sleep(forTimeInterval: 0.3)
    }
    shot("10-echo-after", tree: true)
    let final = report("echo-final", echoWords)
    print("VOICE_QA_ECHO_SHAPES \(shapes)")
    check("echo: injected words appeared", appeared, "\(Set(shapes))")
    if expect["app"] == "pr" {
      check("echo: final shape is two bubbles", final.shape == "two bubbles", final.shape)
      check(
        "echo: never one bubble with two paragraphs",
        !shapes.contains("one bubble, two paragraphs"), "\(Set(shapes))")
    } else {
      check(
        "echo: final shape is one bubble, two paragraphs",
        final.shape == "one bubble, two paragraphs", final.shape)
    }
  }

  func checkTyped() {
    let quiet = Date().addingTimeInterval(60)
    while Date() < quiet, (status()["runs_done"] as? Int ?? 0) < 2 {
      Thread.sleep(forTimeInterval: 1)
    }
    Thread.sleep(forTimeInterval: 2)
    let placeholder = app.staticTexts["Message QM"].firstMatch
    let field = app.textViews.allElementsBoundByIndex.last
    if placeholder.exists {
      placeholder.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    } else {
      field?.tap()
    }
    Thread.sleep(forTimeInterval: 1)
    app.typeText(typedWords.joined(separator: "\n\n"))
    shot("11-typed-draft")
    let send = app.buttons["Send message"].firstMatch
    let sent = tapWhenReady(send, 10)
    check("typed: sent from the composer", sent)
    let typedSeen = Date().addingTimeInterval(20)
    var found = Layout()
    while Date() < typedSeen {
      found = layout(typedWords)
      if found.shape != "absent" && found.shape != "partial" { break }
      Thread.sleep(forTimeInterval: 0.5)
    }
    Thread.sleep(forTimeInterval: 3)
    found = report("typed", typedWords)
    shot("12-typed", tree: true)
    check(
      "typed: one bubble, two paragraphs", found.shape == "one bubble, two paragraphs", found.shape)
  }
}
