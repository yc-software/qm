import json, os, re, shutil, signal, subprocess as sp, sys, threading, time, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

W = Path(sys.argv[1])
CLIENT = sys.argv[2]
SERVER = sys.argv[3]
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
REPO = "https://github.com/yc-software/qm.git"
BUNDLE = "org.qm.ios.liveqa"
WEB = 8123
CORE = 8091
STUB = 8951
PROXY = 8124
os.environ["PATH"] = "/opt/homebrew/opt/postgresql@16/bin:/opt/homebrew/bin:" + os.environ.get("PATH", "")
W.mkdir(parents=True, exist_ok=True)
LOG = open(W / "run.log", "a", buffering=1)
U = ""


def say(*parts):
    LOG.write(time.strftime("%H:%M:%S ") + " ".join(str(p) for p in parts) + "\n")


def run(cmd, cwd=None, log=None, timeout=2400, env=None):
    say("$", " ".join(cmd) if isinstance(cmd, list) else cmd)
    out = open(log, "a") if log else LOG
    try:
        code = sp.run(cmd, cwd=cwd, stdout=out, stderr=sp.STDOUT, timeout=timeout, env=env, shell=isinstance(cmd, str)).returncode
    except sp.TimeoutExpired:
        code = 124
    say("exit", code)
    return code


def capture(cmd, cwd=None):
    return sp.run(cmd, capture_output=True, text=True, cwd=cwd).stdout


def http(method, path, body=None):
    req = urllib.request.Request("http://localhost:%d%s" % (WEB, path), method=method,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={"content-type": "application/json", "origin": "http://localhost:%d" % WEB})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e:
        return e.code, (e.read() or b"")[:300].decode(errors="ignore")
    except Exception as e:
        return -1, str(e)


def export(sha, dest, paths=None):
    git = W / ("git-" + dest.name)
    if not (git / "HEAD").exists():
        run(["git", "init", "-q", "--bare", str(git)])
    if run(["git", "--git-dir", str(git), "fetch", "-q", "--depth", "1", REPO, sha]) != 0:
        raise RuntimeError("fetch failed " + sha)
    shutil.rmtree(dest, ignore_errors=True)
    dest.mkdir(parents=True)
    a = sp.Popen(["git", "--git-dir", str(git), "archive", sha] + (paths or []), stdout=sp.PIPE)
    sp.run(["tar", "xf", "-", "-C", str(dest)], stdin=a.stdout, check=True)
    a.wait()


def backend():
    srv = W / "server"
    export(SERVER, srv)
    run(["brew", "install", "postgresql@16"], log=W / "brew.log")
    pg = W / "pg"
    run(["initdb", "-D", str(pg), "-U", "qa", "--auth=trust"], log=W / "pg.log")
    run(["pg_ctl", "-D", str(pg), "-l", str(W / "pg.log"), "-o", "-p 5432 -k /tmp -c max_connections=500 -c shared_buffers=256MB", "start"])
    time.sleep(3)
    run(["createdb", "-h", "127.0.0.1", "-U", "qa", "qmqa"])
    if run(["npm", "ci", "--no-audit", "--no-fund"], cwd=srv, log=W / "npm.log") != 0:
        raise RuntimeError("npm ci failed")
    run(["npm", "run", "build:connector-sdk"], cwd=srv, log=W / "npm.log")
    sp.Popen(["node", str(HERE / "stub-model.mjs")], env=dict(os.environ, STUB_PORT=str(STUB), STUB_LOG=str(W / "stub-model.log")),
             stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    if run(["bash", str(HERE / "start-core.sh"), str(srv), "postgres://qa@127.0.0.1:5432/qmqa", str(CORE), str(WEB), str(STUB),
            str(W / "core.log")]) != 0:
        raise RuntimeError("core did not start")
    say("policy", http("GET", "/api/admin/scopes/org%3Aacme/command-policy"))
    sp.Popen(["node", str(HERE / "proxy.mjs")], env=dict(os.environ, PROXY_PORT=str(PROXY), UPSTREAM_PORT=str(WEB),
                                                    PROXY_CONTROL_PORT="8944", PROXY_LOG=str(W / "proxy.jsonl")),
             stdout=sp.DEVNULL, stderr=open(W / "proxy.err", "w"))


def psql(q):
    return capture(["psql", "-h", "127.0.0.1", "-U", "qa", "qmqa", "-A", "-F", " | ", "-c", q])


RUNS_Q = ("select left(session_id, 60) as session, status, left(request::jsonb->>'text', 40) as text, "
          "left(coalesce(result, ''), 400) as result, to_timestamp(created_at / 1000.0) as created from runs order by created_at")
APPROVALS_Q = "select id, json->>'sessionId' as session, left(json->>'command', 40) as command, json->>'blocksInput' as blocks from approvals order by 1"


def snap(name):
    sessions = []
    code, listed = http("GET", "/api/sessions?limit=50")
    for s in (listed or {}).get("sessions", []) if isinstance(listed, dict) else []:
        c, body = http("GET", "/api/sessions/%s/approvals" % s["id"])
        sessions.append(dict(id=s["id"], title=s.get("title"), approvals=body))
    try:
        proxy = json.loads(urllib.request.urlopen("http://127.0.0.1:8944/state", timeout=5).read())
        proxy.pop("recent", None)
    except Exception as e:
        proxy = repr(e)
    out = dict(at=time.time(), name=name, approvalsBySession=sessions, runs=psql(RUNS_Q), approvalsTable=psql(APPROVALS_Q),
               proxy=proxy)
    (W / "snaps").mkdir(exist_ok=True)
    put("snaps/%s.json" % name, out)


def busy():
    return int((psql("select count(*) from runs where status in ('pending','running')").splitlines() or ["", "-1"])[1] or -1)


def pending():
    ids = {}
    code, listed = http("GET", "/api/sessions?limit=50")
    for s in (listed or {}).get("sessions", []) if isinstance(listed, dict) else []:
        c, body = http("GET", "/api/sessions/%s/approvals" % s["id"])
        for a in (body or {}).get("approvals", []) if isinstance(body, dict) else []:
            ids[a["requestId"]] = a.get("command", "")[:40]
    return ids


def control():
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def reply(self, text):
            data = text.encode()
            self.send_response(200)
            self.send_header("content-type", "text/plain")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            parts = self.path.strip("/").split("/")
            if parts[0] == "shot":
                name = re.sub(r"[^A-Za-z0-9_.-]", "_", parts[1])
                sp.run(["xcrun", "simctl", "io", U, "screenshot", str(W / "shots" / (name + ".png"))], capture_output=True)
                ids = pending()
                say("shot", name, "pending", json.dumps(ids))
                snap(name)
                return self.reply("ok")
            if parts[0] == "busy":
                n = busy()
                say("busy", n)
                return self.reply(str(n))
            if parts[0] == "session":
                import mint_session
                try:
                    token = mint_session.mint(WEB)
                    say("session minted through desktop sign-in", len(token))
                except Exception as e:
                    say("session mint failed", repr(e))
                    token = ""
                return self.reply(token)
            if parts[0] == "pending":
                ids = pending()
                say("pending", len(ids), json.dumps(ids))
                return self.reply("%d %s" % (len(ids), json.dumps(ids)))
            say("control", self.path)
            return self.reply("ok")

    (W / "shots").mkdir(exist_ok=True)
    server = ThreadingHTTPServer(("127.0.0.1", 8942), H)
    threading.Thread(target=server.serve_forever, daemon=True).start()


UITARGET = '''  QMLiveUITests:
    type: bundle.ui-testing
    platform: iOS
    sources: [LiveUITests]
    info:
      path: LiveUITests/Info.plist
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

UISCHEME = '''  LiveQA:
    build:
      targets:
        QM: all
        QMLiveUITests: [test]
    test:
      targets: [QMLiveUITests]
'''


def client():
    cli = W / "client"
    export(CLIENT, cli, ["ios", "desktop/assets/becalmed-off-halfway-rock.webp"])
    ios = cli / "ios"
    (ios / "Local.xcconfig").write_text("QM_BASE_URL = http:/$()/localhost:%d\nQM_BUNDLE_ID = %s\n" % (PROXY, BUNDLE))
    api = ios / "QM/APIClient.swift"
    text = api.read_text()
    if "token = vault.read()" not in text:
        raise RuntimeError("APIClient anchor missing")
    api.write_text(text.replace("token = vault.read()", 'token = ProcessInfo.processInfo.environment["QA_SESSION"] ?? vault.read()', 1))
    (ios / "LiveUITests").mkdir()
    for f in HERE.glob("*UITests.swift"):
        shutil.copy(f, ios / "LiveUITests" / f.name)
    p = ios / "project.yml"
    t = p.read_text()
    if not t.endswith("\n"):
        t += "\n"
    p.write_text(t.replace("\nschemes:\n", "\n" + UITARGET + "schemes:\n", 1) + UISCHEME)
    run(["xcodegen", "generate"], cwd=ios, log=W / "build.log")
    return ios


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
    udid = capture(["xcrun", "simctl", "create", "LIVEQA", pick["identifier"], rt["identifier"]]).strip()
    say("device", pick["name"], rt["name"], udid)
    put("device.json", dict(device=pick["name"], runtime=rt["name"], xcode=capture(["xcodebuild", "-version"]).strip()))
    return udid


def put(name, value):
    (W / name).write_text(json.dumps(value, indent=1))


def xcb(ios, actions, log, nosign=False, timeout=2400):
    cmd = ["xcodebuild", "-project", "QM.xcodeproj", "-scheme", "LiveQA", "-destination", "id=" + U,
           "-derivedDataPath", str(W / "dd"), "QM_BUNDLE_ID=" + BUNDLE]
    if nosign:
        cmd.append("CODE_SIGNING_ALLOWED=NO")
    return run(cmd + actions, cwd=ios, log=log, timeout=timeout)


def evidence():
    out = {"client": CLIENT, "server": SERVER, "sessions": []}
    code, listed = http("GET", "/api/sessions?limit=50")
    roots = (listed or {}).get("sessions", []) if isinstance(listed, dict) else []
    seen = []
    for s in roots:
        seen.append(s)
        c, kids = http("GET", "/api/sessions/%s/children" % s["id"])
        for k in (kids or {}).get("sessions", []) if isinstance(kids, dict) else []:
            seen.append(k)
    for s in seen:
        c, body = http("GET", "/api/sessions/%s" % s["id"])
        items = (body or {}).get("items", []) if isinstance(body, dict) else []
        rows = []
        for i in items:
            k = i.get("kind")
            if k in ("UserMessage", "AgentMessage"):
                rows.append([i.get("seq"), k, (i.get("text") or "")[:120]])
            elif k == "ToolCall":
                rows.append([i.get("seq"), k, i.get("tool"), (json.dumps(i.get("body") or {}))[:200]])
            elif k == "ToolResult":
                rows.append([i.get("seq"), k, i.get("tool"), (i.get("text") or "")[:220]])
            elif k == "ElicitationResponse":
                rows.append([i.get("seq"), k, "approved=%s" % i.get("approved"), (i.get("elicitId") or "")[:16],
                             json.dumps((i.get("body") or {}).get("command", ""))[:80]])
            else:
                rows.append([i.get("seq"), k])
        c2, appr = http("GET", "/api/sessions/%s/approvals" % s["id"])
        out["sessions"].append(dict(id=s["id"][:8], parent=(s.get("parentSessionId") or "")[:8], title=s.get("title"),
                                    pendingNow=appr, items=rows))
    psql = ["psql", "-h", "127.0.0.1", "-U", "qa", "qmqa", "-A", "-F", " | ", "-c"]
    db = []
    for q in [
        "select id, json->>'sessionId' as session, left(json->>'command', 60) as command, json->>'status' as status, json->>'approved' as approved from approvals order by 1",
        "select left(session_id, 40) as session, status, request::jsonb->>'resumeApproval' as resume, left(request::jsonb->>'text', 50) as text, left(coalesce(result, ''), 140) as result, to_timestamp(created_at / 1000.0) as created from runs order by created_at",
    ]:
        db.append("$ " + q + "\n" + capture(psql + [q]))
    (W / "db.txt").write_text("\n".join(db))
    log = W / "core.log"
    if log.exists():
        lines = [l for l in log.read_text(errors="ignore").splitlines()
                 if "/api/approvals" in l or "/api/turn" in l or "approval" in l.lower() and "decid" in l.lower()]
        (W / "decision-requests.log").write_text("\n".join(lines))
    put("evidence.json", out)


def frames(started):
    text = "".join(p.read_text(errors="ignore") for p in W.glob("uitest*.log"))
    marks = re.findall(r"LIVE_T ([0-9.]+) (.*)", text)
    put("steps.json", [[round(float(t) - started, 1), m] for t, m in marks] if started else marks)
    checks = re.findall(r"LIVE_CHECK (PASS|FAIL) (.*)", text)
    put("checks.json", checks)
    trees = re.findall(r"LIVE_TREE_BEGIN (\S+)\n(.*?)\nLIVE_TREE_END", text, re.S)
    for name, tree in trees:
        (W / "shots" / (name + ".tree.txt")).write_text(tree)


def main():
    global U
    t0 = time.time()
    put("status.json", dict(phase="start", client=CLIENT, server=SERVER))
    put("commits.json", dict(client=CLIENT, server=SERVER, harness=os.environ.get("GITHUB_SHA"), test=os.environ.get("LIVE_TEST"),
                              run="%s/%s/actions/runs/%s/attempts/%s" % (os.environ.get("GITHUB_SERVER_URL"), os.environ.get("GITHUB_REPOSITORY"),
                                                                         os.environ.get("GITHUB_RUN_ID"), os.environ.get("GITHUB_RUN_ATTEMPT"))))
    threads = []
    err = {}

    def bg():
        try:
            backend()
        except Exception as e:
            err["backend"] = repr(e)

    th = threading.Thread(target=bg)
    th.start()
    ios = client()
    U = device()
    build = 1
    for nosign in (False, True):
        if xcb(ios, ["-quiet", "build-for-testing"], W / "build.log", nosign) == 0:
            build = 0
            break
    th.join()
    put("status.json", dict(phase="built", build=build, backend=err.get("backend", "ok"), secs=int(time.time() - t0)))
    if build != 0 or err:
        say("abort", build, err)
        return
    run(["xcrun", "simctl", "boot", U])
    run(["xcrun", "simctl", "bootstatus", U, "-b"], timeout=600)
    run(["xcrun", "simctl", "ui", U, "appearance", "light"])
    control()
    raw = W / "live.mov"
    rec = sp.Popen(["xcrun", "simctl", "io", U, "recordVideo", "--codec=h264", "--force", str(raw)], stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    time.sleep(3)
    started = time.time()
    only = "QMLiveUITests" + ("/LiveApprovalsUITests/" + os.environ["LIVE_TEST"] if os.environ.get("LIVE_TEST") else "")
    xcb(ios, ["test-without-building", "-only-testing:" + only], W / "uitest.log", nosign=False, timeout=1800)
    rec.send_signal(signal.SIGINT)
    try:
        rec.wait(timeout=60)
    except sp.TimeoutExpired:
        rec.kill()
    if raw.exists():
        run(["ffmpeg", "-loglevel", "error", "-y", "-i", str(raw), "-vf", "scale=600:-2", "-c:v", "libx264", "-crf", "26",
             "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(W / "live.mp4")])
        raw.unlink()
    frames(started)
    evidence()
    put("status.json", dict(phase="done", secs=int(time.time() - t0)))


try:
    main()
except Exception as e:
    say("fatal", repr(e))
    put("fatal.json", dict(error=repr(e)))
finally:
    if U:
        run(["xcrun", "simctl", "shutdown", U])
    for name in ["server", "client", "git-server", "git-client", "dd", "pg"]:
        shutil.rmtree(W / name, ignore_errors=True)
