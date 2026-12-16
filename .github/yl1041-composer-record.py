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

  func layout(_ app: XCUIApplication, _ tag: String, _ card: XCUIElement, _ approve: XCUIElement) {
    let any = app.descendants(matching: .any)
    let keyboard = app.keyboards.firstMatch
    let field = app.textViews.firstMatch.exists ? app.textViews.firstMatch : app.textFields.firstMatch
    let screen = app.windows.firstMatch.frame
    let top = keyboard.exists ? keyboard.frame.minY : screen.maxY
    let trayCards = any.matching(NSPredicate(format: "identifier BEGINSWITH 'approval-'")).count
    let ferry = any["agentShortcut-sub-ferry"]
    step(
      "KBCHECK \(tag) keyboard \(keyboard.exists) \(keyboard.frame) composer \(field.frame) card \(card.frame) label \(card.label) approve \(approve.frame) hittable \(approve.isHittable) aboveKeyboard \(approve.frame.maxY <= top) trayCards \(trayCards) ferryRow \(ferry.exists ? ferry.frame : .zero) value \(ferry.value ?? "")"
    )
    print("STRIP_TREE_\(tag) \(app.debugDescription)")
    XCTAssertTrue(approve.isHittable, "\(tag): approve not hittable")
    XCTAssertLessThanOrEqual(approve.frame.maxY, top, "\(tag): approve under the keyboard")
    XCTAssertEqual(trayCards, 0, "\(tag): an approval card is in the subagent tray")
  }

  @MainActor
  func testStrip() throws {
    let app = XCUIApplication()
    control(0)
    app.launch()
    step("launched")
    let any = app.descendants(matching: .any)
    let tray = any["agentShortcut-sub-ferry"].waitForExistence(timeout: 20) || any["agentDock"].exists
    step("tray \(tray) dock \(any["agentDock"].exists ? any["agentDock"].label : "-")")
    Thread.sleep(forTimeInterval: 2.5)

    let field = app.textViews.firstMatch.exists ? app.textViews.firstMatch : app.textFields.firstMatch
    field.tap()
    step("keyboard up")
    Thread.sleep(forTimeInterval: 1.0)
    field.typeText(
      "Book the Sausalito room for March 12, 18 people from 10 to 3, and hold the 8:40 ferry out and the 4:15 back. Ask for a projector and vegetarian lunch for six, then have the ferry agent confirm group fares."
    )
    step("typed")
    Thread.sleep(forTimeInterval: 1.5)
    app.buttons["__SEND__"].firstMatch.tap()
    step("sent")
    Thread.sleep(forTimeInterval: 1.5)
    step("working still")

    let card = any["__CARD__"].firstMatch
    let eyebrow = any["approvalEyebrow"].firstMatch
    let approve = any["__APPROVE__"].firstMatch
    XCTAssertTrue(card.waitForExistence(timeout: 20), "main approval never reached the composer")
    XCTAssertTrue(approve.waitForExistence(timeout: 5), "no approve control for the main approval")
    if !app.keyboards.firstMatch.exists { field.tap() }
    Thread.sleep(forTimeInterval: 3)
    step("main still")
    step("EYEBROW main \(eyebrow.exists ? eyebrow.label : "-") title \(any["approvalTitle"].firstMatch.label)")
    layout(app, "main", card, approve)
    XCTAssertFalse(eyebrow.label.contains("__SUBAGENT_TITLE__"), "main card named a subagent")
    approve.tap()
    step("main approved")
    XCTAssertTrue(gone(card, 10), "main approval did not clear")
    step("main cleared")

    let named = NSPredicate(format: "label CONTAINS %@", "__SUBAGENT_TITLE__")
    XCTAssertTrue(
      any.matching(identifier: "approvalEyebrow").matching(named).firstMatch.waitForExistence(timeout: 25),
      "subagent approval never reached the composer")
    XCTAssertTrue(approve.waitForExistence(timeout: 5), "no approve control for the subagent approval")
    if !app.keyboards.firstMatch.exists { field.tap() }
    Thread.sleep(forTimeInterval: 3)
    step("sub still")
    step("EYEBROW sub \(eyebrow.exists ? eyebrow.label : "-") title \(any["approvalTitle"].firstMatch.label)")
    layout(app, "sub", card, approve)
    approve.tap()
    step("sub approved")
    XCTAssertTrue(gone(card, 15), "subagent approval did not clear")
    Thread.sleep(forTimeInterval: 3)
    step("cleared still")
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


def ui_test():
    ids = dict(SEND="Send message", CARD="approvalCard", APPROVE="approvalApprove", SUBAGENT_TITLE="Check ferry times")
    ids.update(json.loads(os.environ.get("IDS") or "{}"))
    say("ids", ids)
    text = UITEST.replace("__PORT__", str(PORT))
    for key, value in ids.items():
        text = text.replace("__%s__" % key, value)
    return text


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
    (tests / "StripPreviewUITests.swift").write_text(ui_test())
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
             "sub-ferry": ("Check ferry times", "Round trip from the Ferry Building")}
    main = dict(requestId="own-1", sessionId="root",
                command="curl -X POST https://bayrooms.example/api/holds \\\n  -H 'Content-Type: application/json' \\\n  -d '{\"room\":\"Harbor Room\",\"date\":\"2027-03-12\",\"guests\":18,\"from\":\"10:00\",\"to\":\"15:00\",\"extras\":[\"projector\",\"vegetarian lunch x6\"]}'",
                reason="requires approval", summary="Hold the Harbor Room for March 12", purpose="Book the offsite room",
                blocksInput=True, grantModes=dict(session=True, always=False))
    child = dict(requestId="child-1", sessionId="sub-ferry",
                 command="curl -s 'https://ferry.example/api/group-fares?date=2027-03-12&riders=18&out=08:40&back=16:15'",
                 reason="requires approval", summary="Check group fares for 18 riders", purpose="Check ferry times",
                 blocksInput=False, subagent="Check ferry times", grantModes=dict(session=True, always=False))

    def __init__(self):
        self.reset()

    def reset(self):
        self.state = "idle"
        self.since = time.time() * 1000 - 41000
        self.sent = None
        self.replies = []
        self.child_at = None
        self.active = None

    def items(self):
        rows = [
            dict(seq=i + 1, createdAt=1797361000000 + i * 10000,
                 kind="AgentMessage" if i % 2 else "UserMessage", text=text, turnId=str(i // 2),
                 body={"phase": "final_answer"} if i % 2 else {"speakerId": "demo"})
            for i, text in enumerate(MESSAGES)]
        if self.sent:
            rows.append(dict(seq=len(rows) + 1, createdAt=self.sent[1], kind="UserMessage", text=self.sent[0],
                             turnId="run-1", body={"speakerId": "demo"}))
        for at, text, run in self.replies:
            rows.append(dict(seq=len(rows) + 1, createdAt=at, kind="AgentMessage", text=text, turnId=run,
                             body={"phase": "final_answer"}))
        return rows

    def transcript(self):
        return {"session": {"id": "root", "scopeId": "personal:demo", "threadRef": "web:demo:root",
                            "surface": "web", "canContinue": True, "title": "March offsite"},
                "items": self.items()}

    def child_waiting(self):
        return self.state == "sub" and self.child_at is not None and time.time() >= self.child_at

    def children(self):
        rows = []
        for key, offset in [("sub-venues", 0), ("sub-ferry", 4000)]:
            title, purpose = self.names[key]
            waiting = key == "sub-ferry" and self.child_waiting()
            row = dict(id=key, scopeId="personal:demo", threadRef="agent:" + key, parentSessionId="root",
                       title=title, purpose=purpose, working=not waiting,
                       workingSince=self.since + offset, createdAt=self.since + offset,
                       lastActivityAt=time.time() * 1000)
            if waiting:
                row["awaitingInput"] = True
                row["approvals"] = dict(pending=1, latestAt=self.child_at * 1000)
            rows.append(row)
        return rows

    def approvals(self, key):
        if key != "root":
            return []
        if self.state == "main":
            return [self.main]
        if self.child_waiting():
            return [self.child]
        return []

    def events(self, run):
        if run == "run-1":
            yield dict(status="running", startedAt=time.time() * 1000)
            time.sleep(3.5)
            self.state = "main"
            yield dict(status="done", result=dict(status="pending_approval", reason="Waiting on your approval"))
        elif run == "run-2":
            yield dict(status="running", startedAt=time.time() * 1000)
            time.sleep(2.0)
            text = "Held the Harbor Room for March 12, 10 to 3, with a projector and six vegetarian lunches. The ferry agent is checking group fares."
            self.replies.append((time.time() * 1000, text, "run-2"))
            yield dict(status="done", result=dict(status="ok", reply=text))
        else:
            yield dict(status="done", result=dict(status="ok"))


STUB = Stub()


def serve():
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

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
            say("stub GET", self.path, STUB.state)
            if path == "/api/runs/active":
                return self.reply(200, dict(runId=STUB.active if "root" in self.path else None, queued=[]))
            if path == "/api/sessions/root":
                return self.reply(200, STUB.transcript())
            if path == "/api/sessions/root/children":
                return self.reply(200, dict(sessions=STUB.children()))
            if len(parts) == 4 and parts[:2] == ["api", "sessions"] and parts[3] == "approvals":
                found = STUB.approvals(parts[2])
                say("stub approvals", parts[2], [a["requestId"] for a in found])
                return self.reply(200, dict(approvals=found))
            if len(parts) == 4 and parts[:2] == ["api", "runs"] and parts[3] == "events":
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True
                for value in STUB.events(parts[2]):
                    event = dict(type="CUSTOM", name="run", value=value)
                    say("stub event", parts[2], value.get("status"), (value.get("result") or {}).get("status"))
                    if value.get("status") == "done" and STUB.active == parts[2]:
                        STUB.active = None
                    self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
                    self.wfile.flush()
                return
            if len(parts) == 3 and parts[:2] == ["api", "runs"]:
                return self.reply(200, dict(status="done", result=dict(status="ok")))
            say("stub GET 404", self.path)
            return self.reply(404, dict(error="not found"))

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length).decode(errors="ignore") if length else ""
            parts = self.path.split("?")[0].strip("/").split("/")
            if parts[0] == "control":
                STUB.reset()
                say("stub control", parts[1])
                return self.reply(200, dict(phase=int(parts[1])))
            if parts[:2] == ["api", "turn"]:
                text = json.loads(body or "{}").get("text", "")
                say("stub turn", len(text), text[:80])
                STUB.sent = (text, time.time() * 1000)
                STUB.state = "working"
                STUB.active = "run-1"
                return self.reply(200, dict(runId="run-1", status="queued"))
            if parts[:2] == ["api", "approvals"]:
                say("stub approval POST", parts[-1], body)
                if parts[-1] == "own-1" and STUB.state == "main":
                    STUB.state = "sub"
                    STUB.child_at = time.time() + 4.5
                    STUB.active = "run-2"
                    return self.reply(200, dict(status="queued", runId="run-2"))
                if parts[-1] == "child-1" and STUB.child_waiting():
                    STUB.state = "done"
                    return self.reply(200, dict(status="queued", runId="child-run-1"))
                say("stub approval unexpected", parts[-1], STUB.state)
                return self.reply(409, dict(error="not pending"))
            if parts[:2] == ["api", "runs"] and parts[-1] == "signal":
                say("stub signal", parts[2], body)
                return self.reply(200, {})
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
        for label, name in [("typed", "typed"), ("working still", "working-still"), ("main still", "main-still"),
                            ("sub still", "sub-still"), ("cleared still", "cleared-still")]:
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
