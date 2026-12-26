import json
import os
import re
import shutil
import signal
import subprocess as sp
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

W = Path(sys.argv[1])
APP = sys.argv[2]
FIXTURE = sys.argv[3]
HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
IOS = REPO / "ios"
BASE = "60231926fe81516203ae70bb259f1cd9e261c4c0"
PR_HEAD = "210a93db5b163fa8a9b2c0c2044b41983231fdbb"
QUESTION = "What's the capital of Australia?"
REQUEST = "Thanks. Now ask QM to draft a fun fact about Canberra"
INJECTED = "Echo check, first thing said.\n\nEcho check, second thing said."
BUNDLE = "org.qm.ios.voiceqa"
FRONT = 8123
PUBLIC = 8124
CORE = 8091
MODEL = 8951
STUB_STATUS = 8960
CONTROL = 8942
PG = "postgres://qa@127.0.0.1:5432/qmqa"
VENV_PY = os.environ.get("QA_PYTHON", sys.executable)
os.environ["PATH"] = "/opt/homebrew/opt/postgresql@16/bin:/opt/homebrew/bin:" + os.environ.get("PATH", "")
W.mkdir(parents=True, exist_ok=True)
(W / "shots").mkdir(exist_ok=True)
LOG = open(W / "run.log", "a", buffering=1)
U = ""
PROCS = []


def say(*parts):
    LOG.write(time.strftime("%H:%M:%S ") + " ".join(str(p) for p in parts) + "\n")


def run(cmd, cwd=None, log=None, timeout=2400, env=None):
    say("$", " ".join(cmd) if isinstance(cmd, list) else cmd)
    out = open(log, "a") if log else LOG
    try:
        code = sp.run(cmd, cwd=cwd, stdout=out, stderr=sp.STDOUT, timeout=timeout, env=env,
                      shell=isinstance(cmd, str)).returncode
    except sp.TimeoutExpired:
        code = 124
    say("exit", code)
    return code


def capture(cmd, cwd=None):
    return sp.run(cmd, capture_output=True, text=True, cwd=cwd).stdout


def put(name, value):
    (W / name).write_text(json.dumps(value, indent=1))


def spawn(cmd, log, env=None):
    p = sp.Popen(cmd, stdout=open(log, "a"), stderr=sp.STDOUT, env=env)
    PROCS.append(p)
    return p


def psql(query):
    return capture(["psql", "-h", "127.0.0.1", "-U", "qa", "qmqa", "-At", "-c", query])


def fixture():
    events = json.load(open(HERE / "fixture-recorded.json"))
    note = {"kind": FIXTURE, "source": "fixture-recorded.json", "events": len(events)}
    if FIXTURE == "silent-edited":
        first_input = min(e["at_ms"] for e in events if e["event"].get("type") == "session.input_transcript.delta")
        handoff = min(e["at_ms"] for e in events if e["event"].get("type") == "session.delegation.created")
        removed = [e for e in events if e["dir"] == "in" and e["event"].get("type") == "session.output_transcript.delta"
                   and first_input <= e["at_ms"] < handoff]
        events = [e for e in events if e not in removed]
        note.update(edited=True, removed=[[e["at_ms"], e["event"]["delta"]] for e in removed], events=len(events),
                    description="EDITED, not recorded: the voice's output-transcript deltas between the person's first word and the hand-off are removed")
    path = W / "fixture-used.json"
    path.write_text(json.dumps(events, indent=1))
    put("fixture-note.json", note)
    return path


def backend(fixture_path):
    run(["brew", "install", "postgresql@16"], log=W / "brew.log")
    pg = W / "pg"
    run(["initdb", "-D", str(pg), "-U", "qa", "--auth=trust"], log=W / "pg.log")
    run(["pg_ctl", "-D", str(pg), "-l", str(W / "pg.log"), "-o", "-p 5432 -k /tmp -c max_connections=300", "start"])
    time.sleep(3)
    run(["createdb", "-h", "127.0.0.1", "-U", "qa", "qmqa"])
    if run(["npm", "ci", "--no-audit", "--no-fund"], cwd=REPO, log=W / "npm.log") != 0:
        raise RuntimeError("npm ci failed")
    run(["npm", "run", "build:connector-sdk"], cwd=REPO, log=W / "npm.log")
    tls = W / "tls"
    run([VENV_PY, str(HERE / "make_cert.py"), str(tls)])
    run("printf '127.0.0.1 api.openai.com\\n::1 api.openai.com\\n' | sudo tee -a /etc/hosts && sudo dscacheutil -flushcache && sudo killall -HUP mDNSResponder")
    spawn([VENV_PY, str(HERE / "voice_stub.py"), str(fixture_path), str(tls / "leaf.pem"), str(tls / "leaf.key"),
           str(W / "voice-stub.jsonl"), str(STUB_STATUS)], W / "voice-stub.out")
    stub_log = W / "voice-stub.jsonl"
    for _ in range(40):
        if stub_log.exists() and "listening" in stub_log.read_text(errors="ignore"):
            break
        time.sleep(0.5)
    if not stub_log.exists() or "listening" not in stub_log.read_text(errors="ignore"):
        say("voice stub did not bind 443 as the runner user; retrying with sudo")
        PROCS[-1].kill()
        spawn(["sudo", VENV_PY, str(HERE / "voice_stub.py"), str(fixture_path), str(tls / "leaf.pem"), str(tls / "leaf.key"),
               str(W / "voice-stub.jsonl"), str(STUB_STATUS)], W / "voice-stub.out")
        time.sleep(4)
    run(["curl", "-sS", "--cacert", str(tls / "ca.pem"), "https://api.openai.com/v1/hosts-check"])
    spawn(["node", str(HERE / "stub-model.mjs")], W / "stub-model.out",
          env=dict(os.environ, STUB_PORT=str(MODEL), STUB_LOG=str(W / "stub-model.log")))
    spawn([VENV_PY, str(HERE / "proxy.py"), str(FRONT), str(PUBLIC), str(W / "wire.jsonl")], W / "proxy.out")
    if run(["bash", str(HERE / "start-core.sh"), str(REPO), PG, str(CORE), str(PUBLIC), "http://localhost:%d" % FRONT,
            str(MODEL), str(tls / "ca.pem"), str(W / "core.log")]) != 0:
        raise RuntimeError("core did not start")


def control():
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def reply(self, text):
            data = text.encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            parts = self.path.strip("/").split("/")
            if parts[0] == "expect":
                return self.reply(json.dumps(dict(app=APP, fixture=FIXTURE)))
            if parts[0] in ("slow", "hold"):
                seconds, window = float(parts[1]), float(parts[2])
                Path("/tmp/voiceqa-" + parts[0]).write_text("%f %f" % (time.time() + window, seconds))
                say(parts[0], seconds, "for", window)
                return self.reply("{}")
            if parts[0] == "burst":
                threading.Thread(target=burst, args=(parts[1], float(parts[2])), daemon=True).start()
                return self.reply("{}")
            if parts[0] == "inject":
                return self.reply(json.dumps(inject()))
            if parts[0] == "shot":
                name = re.sub(r"[^A-Za-z0-9_.-]", "_", parts[1])
                sp.run(["xcrun", "simctl", "io", U, "screenshot", str(W / "shots" / (name + ".png"))], capture_output=True)
                say("shot", name)
                return self.reply("{}")
            if parts[0] == "status":
                try:
                    with urllib.request.urlopen("http://127.0.0.1:%d/status" % STUB_STATUS, timeout=5) as r:
                        state = json.loads(r.read())
                except Exception as e:
                    state = {"error": repr(e)}
                done = psql("select count(*) from runs where status = 'done'").strip()
                state["runs_done"] = int(done) if done.isdigit() else 0
                return self.reply(json.dumps(state))
            return self.reply("{}")

    server = ThreadingHTTPServer(("127.0.0.1", CONTROL), H)
    threading.Thread(target=server.serve_forever, daemon=True).start()


def burst(name, seconds):
    name = re.sub(r"[^A-Za-z0-9_.-]", "_", name)
    folder = W / "shots" / ("burst-" + name)
    folder.mkdir(parents=True, exist_ok=True)
    index = []
    end = time.time() + seconds
    n = 0
    while time.time() < end:
        t = time.time()
        path = folder / ("%03d.jpg" % n)
        sp.run(["xcrun", "simctl", "io", U, "screenshot", "--type=jpeg", str(path)], capture_output=True)
        index.append([round(t, 3), path.name])
        n += 1
    (folder / "index.json").write_text(json.dumps(index, indent=1))
    say("burst", name, n, "frames")


def inject():
    thread = psql("select session_id from runs order by created_at limit 1").strip()
    body = dict(text=INJECTED, scopeId="personal:qa-tester@example.com", threadRef=thread, fastMode=True, spoken=True,
                idempotencyKey="qa-injected-%d" % int(time.time()), timezone="GMT")
    data = json.dumps(body).encode()
    req = urllib.request.Request("http://localhost:%d/api/turn" % FRONT, data=data, method="POST",
                                 headers={"content-type": "application/json", "origin": "http://localhost:%d" % FRONT})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            result = dict(status=r.status, body=r.read().decode(errors="replace")[:2000])
    except urllib.error.HTTPError as e:
        result = dict(status=e.code, body=e.read().decode(errors="replace")[:2000])
    except Exception as e:
        result = dict(error=repr(e))
    say("inject", json.dumps(result)[:400])
    put("injected-turn.json", dict(request=body, response=result))
    threading.Thread(target=poll_injected, args=(body, result), daemon=True).start()
    return result


def poll_injected(body, result):
    try:
        run_id = json.loads(result.get("body", "{}")).get("runId")
    except ValueError:
        run_id = None
    polls = []
    for _ in range(4):
        time.sleep(1.5)
        if not run_id:
            break
        try:
            with urllib.request.urlopen("http://localhost:%d/api/runs/%s" % (FRONT, run_id), timeout=10) as r:
                polls.append(dict(t=round(time.time(), 3), body=json.loads(r.read())))
        except Exception as e:
            polls.append(dict(t=round(time.time(), 3), error=repr(e)))
    put("injected-turn.json", dict(request=body, response=result, polls_while_running=polls))


def verdict(build, uitest):
    out = []

    def check(name, ok, detail=""):
        out.append(dict(check=name, ok=bool(ok), detail=detail))

    expect_two = APP == "pr" and FIXTURE == "recorded"
    two = QUESTION + "\n\n" + REQUEST
    one = QUESTION + " " + REQUEST
    check("app built", build == 0)
    check("UI test run exited 0", uitest == 0, "xcodebuild exit %s" % uitest)
    ui = json.loads((W / "checks.json").read_text()) if (W / "checks.json").exists() else []
    check("UI test reported checks", len(ui) >= 8, "%d checks" % len(ui))
    for status, name in ui:
        check("UI: " + name.strip()[:160], status == "PASS")
    turns = [json.loads(t["raw_body"]) for t in json.loads((W / "api-turn-requests.json").read_text())
             if t.get("method") == "POST" and t.get("raw_body")]
    voice = [t for t in turns if str(t.get("idempotencyKey", "")).startswith("voice-")]
    check("api/turn bodies: voice, injected and typed", len(turns) == 3, json.dumps([t.get("idempotencyKey", "")[:16] for t in turns]))
    check("one api/turn from the app's voice call", len(voice) == 1, "%d" % len(voice))
    if voice:
        check("api/turn text", voice[0].get("text") == (two if expect_two else one), json.dumps(voice[0].get("text")))
        check("api/turn spoken", voice[0].get("spoken") is True)
    rows = json.loads((W / "db-user-messages.json").read_text()) if (W / "db-user-messages.json").exists() else []
    first = rows[0]["body"] if rows else {}
    source = first.get("source") or {}
    check("stored voice message body.source.spoken is true", source.get("spoken") is True, json.dumps(source))
    check("stored voice message body.display", first.get("display") == (two if expect_two else one), json.dumps(first.get("display")))
    polls = json.loads((W / "run-polls.json").read_text()) if (W / "run-polls.json").exists() else []
    poll = (polls[0].get("body") or {}) if polls else {}
    voice_input = poll.get("input") or (poll.get("run") or {}).get("input") or {}
    check("voice run poll input.spoken", voice_input.get("spoken") is True, json.dumps(voice_input)[:400])
    injected = json.loads((W / "injected-turn.json").read_text()) if (W / "injected-turn.json").exists() else {}
    live = [p.get("body") or {} for p in injected.get("polls_while_running", [])]
    running = [p for p in live if p.get("status") == "running"]
    check("injected run polled while running with input.spoken true",
          bool(running) and all((p.get("input") or {}).get("spoken") is True for p in running),
          json.dumps([[p.get("status"), (p.get("input") or {}).get("spoken")] for p in live]))
    put("verdict.json", out)
    return all(c["ok"] for c in out)


def device():
    types = json.loads(capture(["xcrun", "simctl", "list", "devicetypes", "-j"]))["devicetypes"]
    rts = [r for r in json.loads(capture(["xcrun", "simctl", "list", "runtimes", "-j"]))["runtimes"]
           if r.get("isAvailable") and r.get("name", "").startswith("iOS")]
    rts.sort(key=lambda r: [int(x) for x in re.findall(r"\d+", r.get("version", "0"))])
    rt = rts[-1]
    sup = {e.get("identifier") for e in rt.get("supportedDeviceTypes", [])}
    usable = [k for k in types if not sup or k["identifier"] in sup]
    pick = None
    for name in ["iPhone 17 Pro", "iPhone 16 Pro", "iPhone 18 Pro"]:
        pick = pick or next((k for k in usable if k["name"] == name), None)
    pick = pick or next(k for k in usable if k["name"].startswith("iPhone"))
    udid = capture(["xcrun", "simctl", "create", "VOICEQA", pick["identifier"], rt["identifier"]]).strip()
    say("device", pick["name"], rt["name"], udid)
    put("device.json", dict(device=pick["name"], runtime=rt["name"], xcode=capture(["xcodebuild", "-version"]).strip()))
    return udid


def xcb(actions, log, nosign=False, timeout=2400):
    cmd = ["xcodebuild", "-project", "QM.xcodeproj", "-scheme", "VoiceQA", "-destination", "id=" + U,
           "-derivedDataPath", str(W / "dd"), "QM_BUNDLE_ID=" + BUNDLE]
    if nosign:
        cmd.append("CODE_SIGNING_ALLOWED=NO")
    return run(cmd + actions, cwd=IOS, log=log, timeout=timeout)


def tree_state(label):
    put("tree-%s.json" % label, dict(head=capture(["git", "rev-parse", "HEAD"], cwd=REPO).strip(),
                                     status=capture(["git", "status", "--short"], cwd=REPO).splitlines(),
                                     pr_head_object=capture(["git", "cat-file", "-t", PR_HEAD], cwd=REPO).strip(),
                                     main_base_object=capture(["git", "cat-file", "-t", BASE], cwd=REPO).strip(),
                                     app_sources_vs_pr_head=capture(["git", "diff", "--stat", PR_HEAD, "--", "ios/QM", "ios/QMTests", "plugins", "src"], cwd=REPO).splitlines(),
                                     app_sources_vs_main=capture(["git", "diff", "--stat", BASE, "--", "ios/QM", "ios/QMTests"], cwd=REPO).splitlines(),
                                     voice_js_sha=capture(["shasum", "-a", "256", "ios/QM/Resources/voice.js"], cwd=REPO).strip()))


def client():
    if APP == "main":
        run(["git", "checkout", BASE, "--", "ios/QM"], cwd=REPO)
    tree_state("app-build")
    (IOS / "Local.xcconfig").write_text("QM_BASE_URL = http:/$()/localhost:%d\nQM_BUNDLE_ID = %s\n" % (FRONT, BUNDLE))
    run(["xcodegen", "generate"], cwd=IOS, log=W / "build.log")


def evidence():
    turns = []
    wire = W / "wire.jsonl"
    for line in wire.read_text().splitlines() if wire.exists() else []:
        entry = json.loads(line)
        if entry.get("path", "").startswith("/api/turn"):
            turns.append(entry)
    put("api-turn-requests.json", turns)
    db = []
    for q in [
        "select session_id, seq, kind, author, to_json(text) as text, created_at from items where kind = 'UserMessage' order by created_at",
        "select session_id, seq, body::text as body from items where kind = 'UserMessage' order by created_at",
        "select id, session_id, status, request::jsonb->'spoken' as spoken, to_json(request::jsonb->>'text') as request_text, to_json(request::jsonb->>'displayText') as display_text, left(coalesce(result, ''), 300) as result from runs order by created_at",
    ]:
        db.append("$ " + q + "\n" + psql(q))
    (W / "db.txt").write_text("\n".join(db))
    rows = [json.loads(line) for line in psql("select json_build_object('seq', seq, 'session', session_id, 'created', created_at, 'text', text, 'body', body) from items where kind = 'UserMessage' order by created_at").splitlines() if line.strip()]
    put("db-user-messages.json", rows)
    polls = []
    for run_id in psql("select id from runs order by created_at").split():
        try:
            with urllib.request.urlopen("http://localhost:%d/api/runs/%s" % (FRONT, run_id), timeout=10) as r:
                polls.append(dict(run=run_id, status=r.status, body=json.loads(r.read())))
        except Exception as e:
            polls.append(dict(run=run_id, error=repr(e)))
    put("run-polls.json", polls)
    core = W / "core.log"
    if core.exists():
        noisy = re.compile(r"(?i)error|warn|fail|refused|unavailable|missing|not found|extension")
        secret = re.compile(r"(?i)secret|token|password|authorization|cookie|key=")
        lines = [l for l in core.read_text(errors="ignore").splitlines() if noisy.search(l) and not secret.search(l)]
        (W / "core-warnings.log").write_text("\n".join(lines))
        kinds = {}
        for l in core.read_text(errors="ignore").splitlines():
            if not noisy.search(l):
                continue
            kind = re.sub(r"\b[0-9a-f]{8}-[0-9a-f-]{27}\b", "<uuid>", l)
            kind = re.sub(r"\d+(\.\d+)?", "N", kind)[:220]
            kinds[kind] = kinds.get(kind, 0) + 1
        put("core-log-failure-kinds.json", sorted(([n, k] for k, n in kinds.items()), reverse=True))
        reqs = [l for l in core.read_text(errors="ignore").splitlines() if "/api/turn" in l or "voice" in l.lower()]
        (W / "core-voice-lines.log").write_text("\n".join(l for l in reqs if not secret.search(l)))


def frames(started):
    text = "".join(p.read_text(errors="ignore") for p in W.glob("uitest*.log"))
    marks = re.findall(r"VOICE_QA_T ([0-9.]+) (.*)", text)
    put("steps.json", [[round(float(t) - started, 1), m] for t, m in marks] if started else marks)
    put("checks.json", re.findall(r"VOICE_QA_CHECK (PASS|FAIL) (.*)", text))
    layouts = []
    for kind, t, name, body in re.findall(r"VOICE_QA_(LAYOUT|ELEMENTS) ([0-9.]+) (\S+) (.*)", text):
        try:
            value = json.loads(body)
        except ValueError:
            value = body
        layouts.append(dict(t=float(t), kind=kind.lower(), name=name, value=value))
    put("layouts.json", layouts)
    label = re.findall(r"VOICE_QA_BUBBLE_LABEL_BEGIN\n(.*?)\nVOICE_QA_BUBBLE_LABEL_END", text, re.S)
    put("bubble-label.json", label)
    for name, tree in re.findall(r"VOICE_QA_TREE_BEGIN (\S+)\n(.*?)\nVOICE_QA_TREE_END", text, re.S):
        (W / "shots" / (name + ".tree.txt")).write_text(tree)


def recorder():
    raw = W / "call.mov"
    err = W / "recorder.log"
    rec = sp.Popen(["xcrun", "simctl", "io", U, "recordVideo", "--codec=h264", "--force", str(raw)],
                   stdout=sp.DEVNULL, stderr=open(err, "w"))
    deadline = time.time() + 60
    while time.time() < deadline and "Recording started" not in err.read_text(errors="ignore"):
        time.sleep(0.5)
    return rec, raw, time.time()


def main():
    global U
    t0 = time.time()
    put("status.json", dict(phase="start", app=APP, fixture=FIXTURE))
    for name in ("/tmp/voiceqa-hold", "/tmp/voiceqa-slow"):
        Path(name).unlink(missing_ok=True)
    path = fixture()
    err = {}

    def bg():
        try:
            backend(path)
        except Exception as e:
            err["backend"] = repr(e)

    th = threading.Thread(target=bg)
    th.start()
    client()
    U = device()
    build = 1
    for nosign in (False, True):
        if xcb(["-quiet", "build-for-testing"], W / "build.log", nosign) == 0:
            build = 0
            say("built", "nosign" if nosign else "signed")
            break
    th.join()
    put("status.json", dict(phase="built", build=build, backend=err.get("backend", "ok"), secs=int(time.time() - t0)))
    if build != 0 or err:
        say("abort", build, err)
        return False
    run(["xcrun", "simctl", "boot", U])
    run(["xcrun", "simctl", "bootstatus", U, "-b"], timeout=600)
    run(["xcrun", "simctl", "ui", U, "appearance", "light"])
    run(["xcrun", "simctl", "privacy", U, "grant", "microphone", BUNDLE])
    standin = next((W / "dd" / "Build" / "Products").glob("*-iphonesimulator/VoiceQAInCallStandIn.app"), None)
    say("in-call stand-in", standin)
    if standin:
        run(["xcrun", "simctl", "install", U, str(standin)])
        run(["xcrun", "simctl", "openurl", U, "facetime://?showInCallUI=1"])
        time.sleep(3)
        sp.run(["xcrun", "simctl", "io", U, "screenshot", str(W / "shots" / "00-standin-check.png")], capture_output=True)
        run(["xcrun", "simctl", "terminate", U, "org.qm.voiceqa.incall"])
    control()
    rec, raw, started = recorder()
    uitest = xcb(["test-without-building", "-only-testing:VoiceQAUITests"], W / "uitest.log", timeout=1500)
    rec.send_signal(signal.SIGINT)
    try:
        rec.wait(timeout=60)
    except sp.TimeoutExpired:
        rec.kill()
    if raw.exists():
        run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(raw), "-vf", "scale=600:-2", "-c:v", "libx264", "-crf", "26",
             "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(W / "call.mp4")])
        raw.unlink()
    frames(started)
    run("xcrun simctl spawn %s log show --last 15m --style compact --predicate 'process == \"QM\" AND NOT subsystem == \"com.apple.dt.xctest\"' > %s" % (U, W / "app-oslog.txt"), timeout=300)
    run("xcrun simctl spawn %s log show --last 15m --style compact --predicate 'subsystem BEGINSWITH \"com.apple.calls\" OR process == \"callservicesd\" OR process == \"mediaserverd\" OR process == \"audiomxd\" OR subsystem == \"com.apple.coreaudio\"' > %s" % (U, W / "calls-audio-oslog.txt"), timeout=300)
    evidence()
    passed = verdict(build, uitest)
    put("status.json", dict(phase="done", passed=passed, secs=int(time.time() - t0)))
    return passed


PASSED = False
try:
    PASSED = main()
except Exception as e:
    say("fatal", repr(e))
    put("fatal.json", dict(error=repr(e)))
finally:
    try:
        evidence()
    except Exception as e:
        say("evidence failed", repr(e))
    for p in PROCS:
        p.terminate()
    run("sudo pkill -f voice_stub.py || true")
    if U:
        run(["xcrun", "simctl", "shutdown", U])
    for name in ["dd", "pg", "tls"]:
        shutil.rmtree(W / name, ignore_errors=True)
    for name in ["npm.log", "brew.log", "core.log.pid", "core.log"]:
        (W / name).unlink(missing_ok=True)

sys.exit(0 if PASSED else 1)
