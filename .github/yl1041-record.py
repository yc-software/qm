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

SAMPLE = r'''@MainActor static func sample() -> ChatModel {
    _ = PreviewTouches.installed
    let t = try! JSONDecoder().decode(Transcript.self, from: Data(#"__DATA__"#.utf8))
    return ChatModel(
      conversation: t.session!, client: APIClient(baseURL: URL(string: "http://127.0.0.1:1")!),
      user: "demo", knownSession: true, transcript: t)
  }
  '''

SEQUENCE = r'''    .task { await previewSequence() }
  }

  @MainActor private func previewSequence() async {
    let startTime = Date.now.timeIntervalSince1970 * 1000
    let auto = ProcessInfo.processInfo.environment["STRIP_AUTOTAP"] != nil
    let names = ["Find venues", "Check ferry times", "Look up lunch spots"]
    let purposes = [
      "Private rooms for 18 in Sausalito", "Round trip from the Ferry Building",
      "Waterfront restaurants near the pier",
    ]
    let steps: [(Int, [(Int, Bool)], Bool?)] = [
      (2500, [(0, false)], nil),
      (12000, [(0, false), (1, false), (2, false)], nil),
      (3000, [(0, false), (1, false), (2, false)], true),
      (5000, [(0, false), (1, false), (2, false)], false),
      (5000, [(0, false), (1, true), (2, false)], nil),
      (4000, [(0, false), (2, false)], nil),
      (3000, [(0, false)], nil),
      (3000, [], nil),
    ]
    for (delay, agents, expand) in steps {
      do { try await Task.sleep(for: .milliseconds(delay)) } catch { return }
      var sessions: [Conversation] = []
      for (index, waiting) in agents {
        var row: [String: Any] = [
          "id": String(index), "scopeId": "personal:demo", "threadRef": "agent:" + String(index),
          "parentSessionId": "root", "title": names[index], "purpose": purposes[index],
          "working": !waiting, "workingSince": startTime + (index == 0 ? 2500 : 5500),
        ]
        if waiting { row["awaitingInput"] = true }
        sessions.append(
          try! JSONDecoder().decode(
            Conversation.self, from: JSONSerialization.data(withJSONObject: row)))
      }
      model.branches = NativeAgentBranch.rows(sessions, rootID: "root")
      if auto, let expand { showingRows = expand }
    }'''

UITEST = r'''import XCTest

final class StripPreviewUITests: XCTestCase {
  @MainActor
  func testStrip() throws {
    let app = XCUIApplication()
    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    app.launch()
    print("STRIP_T launched \(Date().timeIntervalSince1970)")
    func tap(_ point: CGPoint) {
      springboard.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0))
        .withOffset(CGVector(dx: point.x, dy: point.y)).tap()
    }
    let single = app.descendants(matching: .any)["agentShortcut-0"]
    let sawSingle = single.waitForExistence(timeout: 20)
    let singleFrame = sawSingle && single.exists ? single.frame : CGRect.zero
    print("STRIP_T single \(sawSingle) \(Date().timeIntervalSince1970) frame \(singleFrame)")
    let dock = app.descendants(matching: .any)["agentDock"]
    XCTAssertTrue(dock.waitForExistence(timeout: 20), "the summary line never appeared")
    Thread.sleep(forTimeInterval: 1.5)
    let frame = dock.frame
    print("STRIP_T dock \(Date().timeIntervalSince1970) frame \(frame) hittable \(dock.isHittable)")
    tap(CGPoint(x: frame.midX, y: frame.minY + frame.height * 0.68))
    let row = app.descendants(matching: .any)["agentShortcut-1"]
    let opened = row.waitForExistence(timeout: 5)
    let rowFrame = opened ? row.frame : CGRect.zero
    print("STRIP_T opened \(opened) \(Date().timeIntervalSince1970) row \(rowFrame)")
    Thread.sleep(forTimeInterval: 2.5)
    let screen = app.frame
    tap(CGPoint(x: screen.midX, y: screen.height * 0.16))
    Thread.sleep(forTimeInterval: 1.0)
    print("STRIP_T closed \(!row.exists) \(Date().timeIntervalSince1970)")
    print("STRIP_TREE \(app.debugDescription)")
    Thread.sleep(forTimeInterval: 20)
    print("STRIP_T end \(Date().timeIntervalSince1970) dockGone \(!dock.exists)")
    XCTAssertTrue(opened, "tapping the summary line did not open the list")
  }
}
'''

UITARGET = '''  QMPreviewUITests:
    type: bundle.ui-testing
    platform: iOS
    sources: [PreviewUITests]
    dependencies:
      - target: QM
    settings:
      base:
        TEST_TARGET_NAME: QM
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
    swap(app, "@UIApplicationDelegateAdaptor", SAMPLE.replace("__DATA__", data) + "@UIApplicationDelegateAdaptor")
    chat = ios / "QM/ChatView.swift"
    for call in ["await model.resume()", "await model.loadRuntime()", "await model.queue.poll()"]:
        swap(chat, call, "()", -1)
    swap(ios / "QM/NativeAgentTrailModel.swift", "private(set) var branches:", "var branches:")
    trail = ios / "QM/NativeAgentTrail.swift"
    text = trail.read_text()
    start = text.index('    .task(id: "' + chr(92) + "(polling)")
    end = text.index("\n    }", start) + 6
    trail.write_text(text[:start] + SEQUENCE + text[end:])
    (ios / "QM/PreviewTouches.swift").write_text(TOUCHES)
    tests = ios / "PreviewUITests"
    tests.mkdir()
    (tests / "StripPreviewUITests.swift").write_text(UITEST)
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
    deadline = time.time() + 40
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


def autotap():
    launched = time.time()
    run(["xcrun", "simctl", "launch", "--terminate-running-process", U, BUNDLE],
        env=dict(os.environ, SIMCTL_CHILD_STRIP_AUTOTAP="1"))
    time.sleep(42)
    return launched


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
    if mode == "uitest":
        log = W / ("uitest-%d.log" % number)

        def test():
            xcb(src, "Preview", ["test-without-building", "-only-testing:QMPreviewUITests"], log, nosign, 420)
            return time.time()

        started, ended = record(raw, test)
        text = log.read_text(errors="ignore") if log.exists() else ""
        found = re.search(r"STRIP_T launched ([0-9.]+)", text)
        if started and found:
            offset = float(found.group(1)) - started - 1.5
        elif started and ended and "STRIP_T" in text:
            offset = ended - started - 33
        else:
            mode = "auto"
    if mode == "auto":
        started, launched = record(raw, autotap)
        if started and launched:
            offset = launched - started - 0.3
    if offset is None or not raw.exists():
        return status(number, "failed", why="recording", commit=sha)
    put("offset.json", dict(offset=offset, mode=mode))
    run(["ffmpeg", "-loglevel", "error", "-y", "-ss", "%.2f" % max(0, offset), "-i", str(raw), "-t", "42",
         "-vf", "scale=828:-2", "-c:v", "libx264", "-crf", "18", "-pix_fmt", "yuv420p",
         "-movflags", "+faststart", str(out)])
    if not out.exists():
        return status(number, "failed", why="ffmpeg", commit=sha)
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
