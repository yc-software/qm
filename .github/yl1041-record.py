import base64, hashlib, json, os, re, select, shutil, signal, subprocess as sp, sys, time
from pathlib import Path

W = Path(sys.argv[1])
SHA = sys.argv[2]
DRY = len(sys.argv) > 3 and sys.argv[3] == "dry"
REPO = "https://github.com/yc-software/qm.git"
BUNDLE = "org.qm.ios.preview1041"
S3 = "https://work-claw-prod-snapshots-835582727679-us-west-2.s3.us-west-2.amazonaws.com/files/uploads/"
os.environ["PATH"] = "/opt/homebrew/bin:" + os.environ.get("PATH", "")
LOG = open(W / "run.log", "a", buffering=1)
U = ""

TOUCHES = r'''import UIKit

@MainActor
enum PreviewTouches {
  static let installed: Bool = {
    guard
      let original = class_getInstanceMethod(UIWindow.self, #selector(UIWindow.sendEvent(_:))),
      let replacement = class_getInstanceMethod(
        UIWindow.self, #selector(UIWindow.previewSendEvent(_:)))
    else { return false }
    method_exchangeImplementations(original, replacement)
    return true
  }()
}

extension UIWindow {
  @objc func previewSendEvent(_ event: UIEvent) {
    previewSendEvent(event)
    guard event.type == .touches, let touches = event.allTouches else { return }
    for touch in touches where touch.phase == .began {
      let point = touch.location(in: self)
      let dot = UIView(frame: CGRect(x: point.x - 20, y: point.y - 20, width: 40, height: 40))
      dot.backgroundColor = UIColor.systemBlue.withAlphaComponent(0.28)
      dot.layer.cornerRadius = 20
      dot.layer.borderWidth = 1.5
      dot.layer.borderColor = UIColor.systemBlue.withAlphaComponent(0.7).cgColor
      dot.isUserInteractionEnabled = false
      addSubview(dot)
      UIView.animate(
        withDuration: 0.5, delay: 0.3, options: [.curveEaseOut],
        animations: { dot.alpha = 0 },
        completion: { _ in dot.removeFromSuperview() })
    }
  }
}
'''

TOUCHES_STUB = '''@MainActor
enum PreviewTouches {
  static let installed = false
}
'''

PORT = 8941

SAMPLE = r'''@MainActor static func sample() -> ChatModel {
    _ = PreviewTouches.installed
    let t = try! JSONDecoder().decode(Transcript.self, from: Data(#"__DATA__"#.utf8))
    return ChatModel(
      conversation: t.session!, client: APIClient(baseURL: URL(string: "http://127.0.0.1:__PORT__")!),
      user: "demo", knownSession: true, transcript: t)
  }
  '''

UITEST = r'''import XCTest

@MainActor
final class StripPreviewUITests: XCTestCase {
  func step(_ name: String) {
    print("STRIP_T \(name) \(Date().timeIntervalSince1970)")
  }

  func control(_ phase: Int) {
    final class Box: @unchecked Sendable { var code = -1 }
    let done = DispatchSemaphore(value: 0)
    let box = Box()
    var request = URLRequest(url: URL(string: "http://127.0.0.1:__PORT__/control/\(phase)")!)
    request.httpMethod = "POST"
    URLSession.shared.dataTask(with: request) { _, response, _ in
      box.code = (response as? HTTPURLResponse)?.statusCode ?? -1
      done.signal()
    }.resume()
    _ = done.wait(timeout: .now() + 10)
    step("phase\(phase) http\(box.code)")
  }

  func gone(_ element: XCUIElement, _ timeout: TimeInterval) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      if !element.exists { return true }
      Thread.sleep(forTimeInterval: 0.25)
    }
    return !element.exists
  }

  @MainActor
  func testStrip() throws {
    let app = XCUIApplication()
    control(0)
    app.launch()
    step("launched")
    let any = app.descendants(matching: .any)
    let venues = any["agentShortcut-sub-venues"]
    XCTAssertTrue(venues.waitForExistence(timeout: 20), "single row never appeared")
    step("single frame \(venues.frame)")
    Thread.sleep(forTimeInterval: 3)

    control(1)
    let dock = any["agentDock"]
    XCTAssertTrue(dock.waitForExistence(timeout: 12), "summary line never appeared")
    let ferry = any["agentShortcut-sub-ferry"]
    _ = gone(ferry, 3)
    step("dock \(dock.label) value \(dock.value ?? "") ferryVisible \(ferry.exists) frame \(dock.frame)")
    Thread.sleep(forTimeInterval: 2.5)

    dock.tap()
    step("expand tapped")
    Thread.sleep(forTimeInterval: 2.0)
    XCTAssertTrue(ferry.waitForExistence(timeout: 5), "tap did not expand the list")
    step("expanded value \(dock.value ?? "") ferry \(ferry.frame) venues \(venues.frame)")
    Thread.sleep(forTimeInterval: 3)

    dock.tap()
    XCTAssertTrue(gone(ferry, 5), "tap did not collapse the list")
    step("collapsed value \(dock.value ?? "")")
    Thread.sleep(forTimeInterval: 2.5)

    control(2)
    let card = any["approval-req-ferry-1"]
    XCTAssertTrue(card.waitForExistence(timeout: 14), "needs-you did not open the approval")
    step("autoexpanded value \(dock.value ?? "") label \(dock.label) card \(card.frame) ferry \(ferry.frame)")
    Thread.sleep(forTimeInterval: 3.5)

    let approve = card.buttons["Approve once"].firstMatch
    XCTAssertTrue(approve.waitForExistence(timeout: 5), "no Approve once button")
    approve.tap()
    step("approve tapped")
    let sheet = app.descendants(matching: .any)["Allow this action?"]
    let sheetButton = app.sheets.buttons["Approve once"].firstMatch
    if sheetButton.waitForExistence(timeout: 4) {
      step("dialog \(sheet.exists)")
      Thread.sleep(forTimeInterval: 1.5)
      sheetButton.tap()
      step("dialog approved")
    } else {
      let alt = app.buttons.matching(identifier: "Approve once").allElementsBoundByIndex
      step("no sheet; approve buttons \(alt.count)")
      if let last = alt.last, alt.count > 1 { last.tap(); step("dialog approved alt") }
    }
    XCTAssertTrue(gone(card, 14), "approval card did not clear")
    step("approval cleared value \(dock.value ?? "") label \(dock.label)")
    Thread.sleep(forTimeInterval: 3)

    step("SKIP stop/retire/dismiss segment")
    step("all retired")
    Thread.sleep(forTimeInterval: 2.5)
    control(7)
    app.terminate()
    app.launch()
    step("relaunched")
    control(10)
    let c6 = any["approval-req-ferry-6"]
    XCTAssertTrue(c6.waitForExistence(timeout: 14), "three-row long approval never appeared")
    Thread.sleep(forTimeInterval: 4)
    step("three down still")
    do {
      let kb = app.keyboards.firstMatch
      let comp = app.textViews.firstMatch.exists ? app.textViews.firstMatch : app.textFields.firstMatch
      let d6 = c6.buttons["Deny"].firstMatch
      let a6 = c6.buttons["Approve once"].firstMatch
      let v = any["agentShortcut-sub-venues"]
      let f = any["agentShortcut-sub-ferry"]
      let l = any["agentShortcut-sub-lunch"]
      let t6 = min(kb.exists ? kb.frame.minY : app.windows.firstMatch.frame.maxY, comp.frame.minY)
      step("KBCHECK three down keyboard \(kb.exists) composer \(comp.frame) nav \(app.navigationBars.firstMatch.frame) venues \(v.exists ? v.frame : .zero) \(v.isHittable) ferry \(f.exists ? f.frame : .zero) lunch \(l.exists ? l.frame : .zero) \(l.isHittable) card \(c6.frame) deny \(d6.frame) hittable \(d6.isHittable) approve \(a6.frame) hittable \(a6.isHittable) aboveComposer \(a6.frame.maxY <= t6 && d6.frame.maxY <= t6)")
    }
    control(7)
    Thread.sleep(forTimeInterval: 6)
    let field = app.textViews.firstMatch.exists ? app.textViews.firstMatch : app.textFields.firstMatch
    field.tap()
    step("keyboard tapped")
    let kcard = any["approval-req-ferry-2"]
    XCTAssertTrue(kcard.waitForExistence(timeout: 14), "keyboard-up approval never appeared")
    Thread.sleep(forTimeInterval: 4)
    step("keyboard still")
    let keyboard = app.keyboards.firstMatch
    let screen = app.windows.firstMatch.frame
    let deny = kcard.buttons["Deny"].firstMatch
    let once = kcard.buttons["Approve once"].firstMatch
    let nav = app.navigationBars.firstMatch
    let top = min(keyboard.exists ? keyboard.frame.minY : screen.maxY, field.frame.minY)
    step("KBCHECK keyboard \(keyboard.exists) \(keyboard.frame) composer \(field.frame) nav \(nav.frame) card \(kcard.frame) deny \(deny.frame) hittable \(deny.isHittable) approve \(once.frame) hittable \(once.isHittable)")
    print("STRIP_TREE \(app.debugDescription)")
    for (name, button) in [("Deny", deny), ("Approve once", once)] {
      XCTAssertTrue(button.exists, "\(name) missing with keyboard up")
      XCTAssertTrue(button.isHittable, "\(name) not hittable with keyboard up")
      XCTAssertGreaterThanOrEqual(button.frame.minY, screen.minY, "\(name) clipped at top")
      XCTAssertLessThanOrEqual(button.frame.maxY, top, "\(name) under the composer or keyboard")
      step("KBCHECK \(name) fully visible above composer")
    }
    XCTAssertGreaterThanOrEqual(kcard.frame.minY, nav.frame.maxY, "card top under the nav bar")
    Thread.sleep(forTimeInterval: 2)
    once.tap()
    step("keyboard approve tapped")
    let kdialog = app.sheets.buttons["Approve once"].firstMatch
    let opened = kdialog.waitForExistence(timeout: 4)
    step("KBCHECK approve opened dialog \(opened)")
    XCTAssertTrue(opened, "Approve once tap did not open the confirmation")
    Thread.sleep(forTimeInterval: 2)
    let cancel = app.sheets.buttons["Cancel"].firstMatch
    if cancel.exists { cancel.tap() } else { app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap() }
    step("keyboard dialog cancelled")
    Thread.sleep(forTimeInterval: 1.5)
    if !keyboard.exists { field.tap(); Thread.sleep(forTimeInterval: 2) }
    step("KBCHECK keyboard back \(keyboard.exists) deny \(deny.frame) hittable \(deny.isHittable)")
    XCTAssertTrue(deny.isHittable, "Deny not hittable after reopening keyboard")
    deny.tap()
    step("KBCHECK deny tapped")
    Thread.sleep(forTimeInterval: 3)
    control(8)
    let lcard = any["approval-req-ferry-3"]
    XCTAssertTrue(lcard.waitForExistence(timeout: 14), "long approval never appeared")
    if !keyboard.exists { field.tap() }
    Thread.sleep(forTimeInterval: 4)
    step("keyboard long still")
    let ldeny = lcard.buttons["Deny"].firstMatch
    let lonce = lcard.buttons["Approve once"].firstMatch
    let ltop = min(keyboard.exists ? keyboard.frame.minY : screen.maxY, field.frame.minY)
    let ferryRow = any["agentShortcut-sub-ferry"]
    step("KBCHECK long keyboard \(keyboard.exists) \(keyboard.frame) composer \(field.frame) nav \(nav.frame) card \(lcard.frame) row \(ferryRow.exists ? ferryRow.frame : .zero) deny \(ldeny.frame) hittable \(ldeny.isHittable) approve \(lonce.frame) hittable \(lonce.isHittable)")
    print("STRIP_TREE_LONG \(app.debugDescription)")
    for (name, button) in [("Deny", ldeny), ("Approve once", lonce)] {
      XCTAssertTrue(button.isHittable, "long: \(name) not hittable")
      XCTAssertLessThanOrEqual(button.frame.maxY, ltop, "long: \(name) under the composer or keyboard")
      step("KBCHECK long \(name) fully visible above composer")
    }
    XCTAssertGreaterThanOrEqual(lcard.frame.minY, nav.frame.maxY, "long: card top under the nav bar")
    lonce.tap()
    let lopened = app.sheets.buttons["Approve once"].firstMatch.waitForExistence(timeout: 4)
    step("KBCHECK long approve opened dialog \(lopened)")
    XCTAssertTrue(lopened, "long: Approve once tap did not open the confirmation")
    Thread.sleep(forTimeInterval: 2)
    let lcancel = app.sheets.buttons["Cancel"].firstMatch
    if lcancel.exists { lcancel.tap() } else { app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap() }
    Thread.sleep(forTimeInterval: 2)
    control(9)
    let c4 = any["approval-req-ferry-4"]
    let c5 = any["approval-req-ferry-5"]
    _ = c4.waitForExistence(timeout: 14)
    if !keyboard.exists { field.tap() }
    Thread.sleep(forTimeInterval: 4)
    step("keyboard two still")
    step("KBCHECK two keyboard \(keyboard.exists) composer \(field.frame) card4 \(c4.exists ? c4.frame : .zero) approve4 hittable \(c4.buttons["Approve once"].firstMatch.isHittable) card5 \(c5.exists ? c5.frame : .zero)")
    if c5.exists {
      c4.swipeUp()
      Thread.sleep(forTimeInterval: 2)
      let d5 = c5.buttons["Deny"].firstMatch
      let a5 = c5.buttons["Approve once"].firstMatch
      let top5 = min(keyboard.exists ? keyboard.frame.minY : screen.maxY, field.frame.minY)
      step("KBCHECK two scrolled card5 \(c5.frame) deny \(d5.frame) hittable \(d5.isHittable) approve \(a5.frame) hittable \(a5.isHittable) aboveComposer \(a5.frame.maxY <= top5 && d5.frame.maxY <= top5)")
      step("keyboard two scrolled still")
    }
    Thread.sleep(forTimeInterval: 2)
    control(10)
    if !keyboard.exists { field.tap() }
    let c6 = any["approval-req-ferry-6"]
    XCTAssertTrue(c6.waitForExistence(timeout: 14), "three-row long approval never appeared")
    Thread.sleep(forTimeInterval: 4)
    step("three up still")
    do {
      let kb = app.keyboards.firstMatch
      let comp = app.textViews.firstMatch.exists ? app.textViews.firstMatch : app.textFields.firstMatch
      let d6 = c6.buttons["Deny"].firstMatch
      let a6 = c6.buttons["Approve once"].firstMatch
      let v = any["agentShortcut-sub-venues"]
      let f = any["agentShortcut-sub-ferry"]
      let l = any["agentShortcut-sub-lunch"]
      let t6 = min(kb.exists ? kb.frame.minY : app.windows.firstMatch.frame.maxY, comp.frame.minY)
      step("KBCHECK three up keyboard \(kb.exists) composer \(comp.frame) nav \(app.navigationBars.firstMatch.frame) venues \(v.exists ? v.frame : .zero) \(v.isHittable) ferry \(f.exists ? f.frame : .zero) lunch \(l.exists ? l.frame : .zero) \(l.isHittable) card \(c6.frame) deny \(d6.frame) hittable \(d6.isHittable) approve \(a6.frame) hittable \(a6.isHittable) aboveComposer \(a6.frame.maxY <= t6 && d6.frame.maxY <= t6)")
    }
    step("keyboard done")
    step("end")
  }
}
'''

UITARGET = '''  QMPreviewUITests:
    type: bundle.ui-testing
    platform: iOS
    sources: [PreviewUITests]
    info:
      path: PreviewUITests/Info.plist
      properties:
        NSAppTransportSecurity:
          NSAllowsArbitraryLoads: true
    dependencies:
      - target: QM
    settings:
      base:
        TEST_TARGET_NAME: QM
        GENERATE_INFOPLIST_FILE: YES
'''

UISCHEME = '''  Preview:
    build:
      targets:
        QM: all
        QMPreviewUITests: [test]
    test:
      targets: [QMPreviewUITests]
'''

MESSAGES = [
    "Can you help me plan our March offsite?",
    "How many people are coming, and where should I look?",
    "18 people. Somewhere north of the city, ideally near the water.",
    "I\u2019d start with Sausalito or Tiburon. Both have ferry access and places to meet within walking distance of the dock.\n\nFor 18 people, I\u2019d look for a private room with a little extra space for small groups.",
    "What would a day in Sausalito look like?",
    "We could take the morning ferry, spend two hours on planning, then have lunch on the waterfront. That leaves the afternoon open for a walk before the ferry back.",
    "Check venues, ferry times and lunch options for March 12.",
    "I\u2019ll check all three and put together a schedule.",
]


def say(*parts):
    LOG.write(time.strftime("%H:%M:%S ") + " ".join(str(part) for part in parts) + "\n")


def put(name, value):
    tmp = W / (name + ".tmp")
    tmp.write_text(json.dumps(value))
    os.replace(tmp, W / name)


def status(run_number, phase, **more):
    put("status.json", dict(run=run_number, phase=phase, at=time.strftime("%H:%M:%S"), **more))
    say("PHASE", run_number, phase, more)


def run(cmd, cwd=None, log=None, timeout=1800, env=None):
    say("$", " ".join(cmd))
    out = open(log, "a") if log else LOG
    try:
        code = sp.run(cmd, cwd=cwd, stdout=out, stderr=sp.STDOUT, timeout=timeout, env=env).returncode
    except sp.TimeoutExpired:
        code = 124
    except OSError as error:
        say("could not start:", error)
        code = 127
    say("exit", code)
    return code


def capture(cmd):
    return sp.run(cmd, capture_output=True, text=True).stdout


def fetch():
    git = W / "git"
    if not (git / "HEAD").exists():
        run(["git", "init", "-q", "--bare", str(git)])
    if run(["git", "--git-dir", str(git), "fetch", "-q", "--depth", "1", REPO, SHA]) != 0:
        return False
    return capture(["git", "--git-dir", str(git), "rev-parse", "FETCH_HEAD"]).strip() == SHA


def export(sha, dest):
    shutil.rmtree(dest, ignore_errors=True)
    dest.mkdir(parents=True)
    archive = sp.Popen(
        ["git", "--git-dir", str(W / "git"), "archive", sha, "ios",
         "desktop/assets/becalmed-off-halfway-rock.webp"], stdout=sp.PIPE)
    untar = sp.run(["tar", "xf", "-", "-C", str(dest)], stdin=archive.stdout)
    archive.wait()
    return archive.returncode == 0 and untar.returncode == 0


def swap(path, old, new, count=1):
    text = path.read_text()
    if old not in text:
        raise RuntimeError("anchor missing in %s: %s" % (path.name, old))
    path.write_text(text.replace(old, new, count))


def patch(src):
    ios = src / "ios"
    items = [
        dict(seq=i + 1, createdAt=1797361000000 + i * 10000,
             kind="AgentMessage" if i % 2 else "UserMessage", text=text, turnId=str(i // 2),
             body={"phase": "final_answer"} if i % 2 else {"speakerId": "demo"})
        for i, text in enumerate(MESSAGES)
    ]
    data = json.dumps({
        "session": {"id": "root", "scopeId": "personal:demo", "threadRef": "web:demo:root",
                    "surface": "web", "canContinue": True, "title": "March offsite"},
        "items": items}, ensure_ascii=False)
    app = ios / "QM/QMApp.swift"
    swap(app, "RootView(model: delegate.model).tint(QMTheme.ink)",
         "NavigationStack { ChatView(model: Self.sample()) }.environment(delegate.model).tint(QMTheme.ink)")
    swap(app, "@UIApplicationDelegateAdaptor",
         SAMPLE.replace("__DATA__", data).replace("__PORT__", str(PORT)) + "@UIApplicationDelegateAdaptor")
    chat = ios / "QM/ChatView.swift"
    for call in ["await model.resume()", "await model.loadRuntime()", "await model.queue.poll()"]:
        swap(chat, call, "()", -1)
    (ios / "QM/PreviewTouches.swift").write_text(TOUCHES)
    tests = ios / "PreviewUITests"
    tests.mkdir()
    (tests / "StripPreviewUITests.swift").write_text(UITEST.replace("__PORT__", str(PORT)))
    project = ios / "project.yml"
    text = project.read_text()
    if "\nschemes:\n" not in text:
        raise RuntimeError("anchor missing in project.yml")
    if not text.endswith("\n"):
        text += "\n"
    project.write_text(text.replace("\nschemes:\n", "\n" + UITARGET + "schemes:\n", 1) + UISCHEME)


def device():
    listed = json.loads(capture(["xcrun", "simctl", "list", "devices", "available", "-j"]))["devices"]
    for group in listed.values():
        for entry in group:
            if entry.get("name") == "YL1041":
                return entry["udid"]
    types = json.loads(capture(["xcrun", "simctl", "list", "devicetypes", "-j"]))["devicetypes"]
    runtimes = [
        runtime for runtime in json.loads(capture(["xcrun", "simctl", "list", "runtimes", "-j"]))["runtimes"]
        if runtime.get("isAvailable") and runtime.get("name", "").startswith("iOS")
    ]
    runtimes.sort(key=lambda runtime: [int(part) for part in re.findall(r"\d+", runtime.get("version", "0"))])
    runtime = runtimes[-1]
    supported = {entry.get("identifier") for entry in runtime.get("supportedDeviceTypes", [])}
    usable = [kind for kind in types if not supported or kind["identifier"] in supported]
    pick = None
    for name in ["iPhone 18 Pro", "iPhone 17 Pro", "iPhone 16 Pro"]:
        pick = pick or next((kind for kind in usable if kind["name"] == name), None)
    pick = pick or next(kind for kind in usable if kind["name"].startswith("iPhone"))
    udid = capture(["xcrun", "simctl", "create", "YL1041", pick["identifier"], runtime["identifier"]]).strip()
    say("device", pick["name"], runtime["name"], udid)
    return udid


def xcb(src, scheme, actions, log, nosign, timeout=1800):
    cmd = ["xcodebuild", "-project", "QM.xcodeproj", "-scheme", scheme, "-destination", "id=" + U,
           "-derivedDataPath", str(W / "dd"), "QM_BUNDLE_ID=" + BUNDLE]
    if nosign:
        cmd.append("CODE_SIGNING_ALLOWED=NO")
    return run(cmd + actions, cwd=src / "ios", log=log, timeout=timeout)


def build(src, number):
    log = W / ("build-%d.log" % number)
    touches = src / "ios/QM/PreviewTouches.swift"
    attempts = [(True, False), (False, False), (False, True)]
    for full, nosign in attempts:
        touches.write_text(TOUCHES if full else TOUCHES_STUB)
        if xcb(src, "Preview", ["-quiet", "build-for-testing"], log, nosign) == 0:
            return "uitest", nosign, full
    for full, nosign in attempts:
        touches.write_text(TOUCHES if full else TOUCHES_STUB)
        if xcb(src, "QM", ["-quiet", "build"], log, nosign) == 0:
            return "auto", nosign, full
    return None, False, False


def record(raw, action):
    recorder = sp.Popen(
        ["xcrun", "simctl", "io", U, "recordVideo", "--codec=h264", "--force", str(raw)],
        stdout=sp.DEVNULL, stderr=sp.PIPE, text=True)
    started = None
    deadline = time.time() + 150
    while time.time() < deadline and recorder.poll() is None:
        if select.select([recorder.stderr], [], [], 1)[0]:
            line = recorder.stderr.readline()
            say("recorder:", line.strip())
            if "Recording started" in line:
                started = time.time()
                break
    if started is None:
        recorder.kill()
        return None, None
    result = None
    try:
        time.sleep(0.5)
        result = action()
    finally:
        time.sleep(0.5)
        recorder.send_signal(signal.SIGINT)
        try:
            recorder.wait(timeout=40)
        except sp.TimeoutExpired:
            recorder.kill()
    return started, result


class Stub:
    names = {"sub-venues": ("Find venues", "Private rooms for 18 in Sausalito"),
             "sub-ferry": ("Check ferry times", "Round trip from the Ferry Building"),
             "sub-lunch": ("Look up lunch spots", "Waterfront restaurants near the pier")}

    def __init__(self):
        self.reset()

    def reset(self):
        self.phase = 0
        self.since = time.time() * 1000
        self.done = {}
        self.stopped = False

    def child(self, key, working=True, waiting=False, failed=False):
        now = time.time() * 1000
        title, purpose = self.names[key]
        row = dict(id=key, scopeId="personal:demo", threadRef="agent:" + key, parentSessionId="root",
                   title=title, purpose=purpose, working=working and not waiting,
                   workingSince=self.since + (0 if key == "sub-venues" else 4000),
                   createdAt=self.since + (0 if key == "sub-venues" else 4000),
                   lastActivityAt=self.done.get(key, now))
        if waiting:
            row["awaitingInput"] = True
        if failed:
            row["lastTurnFailed"] = True
        return row

    def children(self):
        p = self.phase
        if p == 0:
            return [self.child("sub-venues")]
        if p in (7, 8, 9):
            self.done.pop("sub-ferry", None)
            return [self.child("sub-ferry", waiting=True)]
        if p == 10:
            self.done.clear()
            return [self.child("sub-venues"), self.child("sub-ferry", waiting=True), self.child("sub-lunch")]
        rows = []
        for key in ["sub-venues", "sub-ferry", "sub-lunch"]:
            ended = (key == "sub-venues" and p >= 4) or (key == "sub-lunch" and self.stopped) or (
                key == "sub-ferry" and p >= 5)
            if ended:
                self.done.setdefault(key, time.time() * 1000)
            rows.append(self.child(key, working=not ended, waiting=key == "sub-ferry" and p == 2,
                                   failed=key == "sub-ferry" and p >= 5))
        return rows

    def approvals(self, key):
        if key == "sub-ferry" and self.phase == 10:
            command = " \\\n  ".join(["curl -s https://ferry.example/schedules/sausalito"] + [
                "-H 'X-Leg-%02d: ferry-building-to-sausalito-%02d'" % (i, i) for i in range(1, 25)])
            return [dict(requestId="req-ferry-6", command=command,
                         summary="Fetch every Sausalito ferry leg", purpose="Check ferry times",
                         grantModes=dict(session=True, always=False))]
        if key == "sub-ferry" and self.phase == 9:
            return [dict(requestId="req-ferry-%d" % n, command="curl -s https://ferry.example/schedules/%s" % where,
                         summary="Fetch the %s ferry schedule" % where.title(), purpose="Check ferry times",
                         grantModes=dict(session=True, always=False)) for n, where in [(4, "sausalito"), (5, "tiburon")]]
        if key == "sub-ferry" and self.phase == 8:
            command = " \\\n  ".join(["curl -s https://ferry.example/schedules/sausalito"] + [
                "-H 'X-Leg-%02d: ferry-building-to-sausalito-%02d'" % (i, i) for i in range(1, 25)])
            return [dict(requestId="req-ferry-3", command=command,
                         summary="Fetch every Sausalito ferry leg", purpose="Check ferry times",
                         grantModes=dict(session=True, always=False))]
        if key == "sub-ferry" and self.phase in (2, 7):
            return [dict(requestId="req-ferry-%d" % (1 if self.phase == 2 else 2), command="curl -s https://ferry.example/schedules/sausalito",
                         summary="Fetch the Sausalito ferry schedule", purpose="Check ferry times",
                         grantModes=dict(session=True, always=False))]
        return []


STUB = Stub()


def serve():
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    class Handler(BaseHTTPRequestHandler):
        def reply(self, code, value):
            body = json.dumps(value).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

        def do_GET(self):
            path = self.path.split("?")[0]
            parts = path.strip("/").split("/")
            if path == "/api/runs/active":
                say("stub runs/active", self.path)
                return self.reply(200, dict(runId="run-lunch-1"))
            if path == "/api/sessions/root/children":
                rows = STUB.children()
                say("stub children phase", STUB.phase, [(r["id"], r["working"], r.get("awaitingInput")) for r in rows])
                return self.reply(200, dict(sessions=rows))
            if len(parts) == 4 and parts[:2] == ["api", "sessions"] and parts[3] == "approvals":
                found = STUB.approvals(parts[2])
                say("stub approvals", parts[2], STUB.phase, len(found))
                return self.reply(200, dict(approvals=found))
            say("stub GET 404", self.path)
            return self.reply(404, dict(error="not found"))

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length).decode(errors="ignore") if length else ""
            parts = self.path.split("?")[0].strip("/").split("/")
            if parts[0] == "control":
                if int(parts[1]) == 0:
                    STUB.reset()
                    STUB.since -= 41000
                STUB.phase = int(parts[1])
                say("stub control", STUB.phase)
                return self.reply(200, dict(phase=STUB.phase))
            if parts[:2] == ["api", "runs"] and parts[-1] == "signal":
                say("stub signal", parts[2], body)
                STUB.stopped = True
                return self.reply(200, {})
            if parts[:2] == ["api", "approvals"]:
                say("stub approval POST", parts[-1], body)
                if STUB.phase == 2:
                    STUB.phase = 3
                return self.reply(200, dict(status="ok"))
            say("stub POST 404", self.path, body[:200])
            return self.reply(404, dict(error="not found"))

    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    say("stub listening", PORT)


def publish(out, sha, number, mode, touches):
    data = out.read_bytes()
    checksum = base64.b64encode(hashlib.sha256(data).digest()).decode()
    link = W / "upload-url"
    link.unlink(missing_ok=True)
    put("meta.json", dict(run=number, commit=sha, mode=mode, touches=touches, size=len(data),
                          sha256=checksum, file=str(out)))
    deadline = time.time() + 20 * 60
    while time.time() < deadline and not (W / "skip-upload").exists():
        if link.exists():
            url = link.read_text().strip()
            link.unlink(missing_ok=True)
            if url.startswith(S3) and not re.search(r"\s", url):
                sent = sp.run(
                    ["curl", "-sS", "-o", "/dev/null", "-w", "%{http_code}", "-T", str(out),
                     "-H", "x-amz-checksum-sha256: " + checksum, url], capture_output=True, text=True)
                put("uploaded.json", dict(run=number, http=sent.stdout, error=sent.stderr[-300:]))
                say("upload", sent.stdout, sent.stderr[-300:])
                if sent.stdout == "200":
                    return
            else:
                say("ignored an upload link outside QM Files storage")
        time.sleep(2)


def unit(number):
    sha = SHA
    clean = W / "clean"
    log = W / ("unit-%d.log" % number)
    if not export(sha, clean):
        return put("unit.json", dict(run=number, commit=sha, error="export failed"))
    lint = run(["xcrun", "swift-format", "lint", "--strict", "--recursive", "QM", "QMTests"],
               cwd=clean / "ios", log=log)
    run(["xcodegen", "generate"], cwd=clean / "ios", log=log)
    tests = run(
        ["xcodebuild", "-project", "QM.xcodeproj", "-scheme", "QM", "-destination", "id=" + U,
         "-derivedDataPath", str(W / "dd"),
         "-only-testing:QMTests/ChatScrollTests/testAcceptedSendRetiresFailedSubagentRow",
         "-only-testing:QMTests/ChatScrollTests/testFailedSubagentRowRetiresOnNextPromptWithoutMovingReadingPosition",
         "test"], cwd=clean / "ios", log=log, timeout=1800)
    put("unit.json", dict(run=number, commit=sha, lint=lint, tests=tests))


def once(number):
    global U
    sha = SHA
    status(number, "fetch")
    src = W / "src"
    if not fetch() or not export(sha, src):
        return status(number, "failed", why="could not fetch the commit")
    try:
        patch(src)
    except Exception as error:
        return status(number, "failed", why="preview patch: %s" % error, commit=sha)
    if DRY:
        return status(number, "dry", commit=sha)
    U = device()
    status(number, "build", commit=sha)
    if run(["xcodegen", "generate"], cwd=src / "ios", log=W / ("build-%d.log" % number)) != 0:
        return status(number, "failed", why="xcodegen", commit=sha)
    mode, nosign, touches = build(src, number)
    if not mode:
        return status(number, "failed", why="build", commit=sha)
    serve()
    status(number, "boot", commit=sha, mode=mode)
    run(["xcrun", "simctl", "bootstatus", U, "-b"], timeout=600)
    run(["xcrun", "simctl", "ui", U, "appearance", "light"])
    run(["xcrun", "simctl", "status_bar", U, "override", "--time", "9:41", "--batteryLevel", "100",
         "--batteryState", "charged", "--wifiBars", "3", "--cellularBars", "4"])
    run(["xcrun", "simctl", "install", U, str(W / "dd/Build/Products/Debug-iphonesimulator/QM.app")])
    run(["xcrun", "simctl", "launch", U, BUNDLE])
    time.sleep(4)
    run(["xcrun", "simctl", "terminate", U, BUNDLE])
    status(number, "record", commit=sha, mode=mode)
    raw = W / ("raw-%d.mov" % number)
    out = W / ("strip-%d.mp4" % number)
    offset = None
    length = None
    if mode == "uitest":
        log = W / ("uitest-%d.log" % number)

        def test():
            xcb(src, "Preview", ["test-without-building", "-only-testing:QMPreviewUITests"], log, nosign, 420)
            return time.time()

        STUB.reset()
        started, ended = record(raw, test)
        text = log.read_text(errors="ignore") if log.exists() else ""
        found = re.search(r"STRIP_T launched ([0-9.]+)", text)
        last = re.search(r"STRIP_T end ([0-9.]+)", text)
        if started and found:
            offset = float(found.group(1)) - started - 1.5
            length = (float(last.group(1)) + 0.5 if last else ended) - float(found.group(1)) + 1.5
    if offset is None or not raw.exists():
        return status(number, "failed", why="recording", commit=sha)
    put("offset.json", dict(offset=offset, length=length, mode=mode))
    run(["ffmpeg", "-loglevel", "error", "-y", "-ss", "%.2f" % max(0, offset), "-i", str(raw), "-t", "%.2f" % length,
         "-vf", "scale=828:-2", "-c:v", "libx264", "-crf", "18", "-pix_fmt", "yuv420p",
         "-movflags", "+faststart", str(out)])
    if not out.exists():
        return status(number, "failed", why="ffmpeg", commit=sha)
    if mode == "uitest":
        for label, name in [("keyboard still", "keyboard-still"), ("keyboard long still", "keyboard-long-still"),
                            ("keyboard two still", "keyboard-two-still"), ("keyboard two scrolled still", "keyboard-two-scrolled-still"),
                            ("three down still", "three-down-still"), ("three up still", "three-up-still")]:
            kstill = re.search(r"STRIP_T %s ([0-9.]+)" % label, text)
            if kstill and found:
                at = float(kstill.group(1)) - float(found.group(1)) + 1.5
                run(["ffmpeg", "-loglevel", "error", "-y", "-ss", "%.2f" % at, "-i", str(out), "-frames:v", "1",
                     str(W / ("%s-%d.png" % (name, number)))])
    status(number, "video", commit=sha, mode=mode, touches=touches)
    publish(out, sha, number, mode, touches)
    if not os.environ.get("SKIP_UNIT"):
        status(number, "unit", commit=sha, mode=mode)
        unit(number)
    status(number, "done", commit=sha, mode=mode)


def main():
    try:
        once(1)
    except Exception as error:
        status(1, "failed", why="script: %r" % (error,))
    if DRY:
        return
    if U:
        run(["xcrun", "simctl", "shutdown", U])
        run(["xcrun", "simctl", "delete", U])
    for name in ["src", "clean", "git"]:
        shutil.rmtree(W / name, ignore_errors=True)
    if not os.environ.get("KEEP_RAW"):
        for raw in W.glob("raw-*.mov"):
            raw.unlink()
    put("finished.json", json.loads((W / "status.json").read_text()))


main()
