import { tmpdir } from "node:os";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, cp, lchown, mkdir, mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createServer, request, ServerResponse } from "node:http";
import { connect } from "node:net";
import { createHmac, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const execFileAsync = promisify(execFile);
const GRANT_SHARED_DATA_SCRIPT = [
  "import errno, os, stat, sys",
  "root, uid, gid = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])",
  "chown_supported = os.geteuid() == 0",
  "shared_uids = {uid, 10002}",
  "os.makedirs(root, exist_ok=True)",
  "flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC",
  "skip_open = {errno.ELOOP, errno.ENOENT, errno.ENXIO, errno.EOPNOTSUPP}",
  "def fix(fd):",
  "    global chown_supported",
  "    st = os.fstat(fd)",
  "    is_dir = stat.S_ISDIR(st.st_mode)",
  "    if not is_dir and not stat.S_ISREG(st.st_mode):",
  "        return False",
  "    needs_chown = (st.st_uid != uid or st.st_gid != gid) if is_dir else (st.st_gid != gid or st.st_uid not in shared_uids)",
  "    if chown_supported and needs_chown:",
  "        try:",
  "            os.fchown(fd, uid, gid)",
  "        except OSError as exc:",
  "            if exc.errno in (errno.EPERM, errno.EOPNOTSUPP):",
  "                chown_supported = False",
  "            else:",
  "                raise",
  "    mode = 0o2775 if is_dir else (stat.S_IMODE(st.st_mode) | 0o660)",
  "    if stat.S_IMODE(st.st_mode) != mode:",
  "        os.fchmod(fd, mode)",
  "    return is_dir",
  "root_fd = os.open(root, flags | os.O_DIRECTORY)",
  "stack = []",
  "try:",
  "    try:",
  "        if fix(root_fd):",
  "            stack.append((root_fd, iter(os.listdir(root_fd))))",
  "        else:",
  "            os.close(root_fd)",
  "    except BaseException:",
  "        os.close(root_fd)",
  "        raise",
  "    while stack:",
  "        fd, entries = stack[-1]",
  "        name = next(entries, None)",
  "        if name is None:",
  "            stack.pop()",
  "            os.close(fd)",
  "            continue",
  "        try:",
  "            st = os.lstat(name, dir_fd=fd)",
  "        except OSError as exc:",
  "            if exc.errno == errno.ENOENT:",
  "                continue",
  "            raise",
  "        if stat.S_ISLNK(st.st_mode):",
  "            continue",
  "        if stat.S_ISREG(st.st_mode) and (stat.S_IMODE(st.st_mode) & 0o660) == 0o660 and (not chown_supported or (st.st_gid == gid and st.st_uid in shared_uids)):",
  "            continue",
  "        try:",
  "            child = os.open(name, flags, dir_fd=fd)",
  "        except OSError as exc:",
  "            if exc.errno in skip_open:",
  "                continue",
  "            raise",
  "        try:",
  "            if fix(child):",
  "                stack.append((child, iter(os.listdir(child))))",
  "            else:",
  "                os.close(child)",
  "        except BaseException:",
  "            os.close(child)",
  "            raise",
  "finally:",
  "    for fd, _ in stack:",
  "        os.close(fd)",
].join("\n");

export const SHUTDOWN_GRACE_MS = 20_000;
const READINESS_SWEEP_MS = 5_000;
const READINESS_MISSES = 3;
const APP_UID = 10001;
const APP_GID = 10001;

export function previewUser(port) {
  return port === 81 ? { uid: 10002, gid: APP_GID, name: "preview" } : { uid: APP_UID, gid: APP_GID, name: "app" };
}

export async function grantSharedData(dataDir) {
  await execFileAsync("python3", ["-c", GRANT_SHARED_DATA_SCRIPT, dataDir, String(APP_UID), String(APP_GID)]);
}

function git(args, cwd, env) {
  return new Promise((resolveGit, rejectGit) => {
    const child = spawn("git", args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (error) => rejectGit(new Error(`Could not start Git for the app source: ${error.message}`)));
    child.on("exit", (code, signal) =>
      code === 0
        ? resolveGit(Buffer.concat(stdout).toString("utf8"))
        : rejectGit(
            new Error(
              `App source Git command failed (${signal ?? code}): ${Buffer.concat(stderr).toString("utf8").trim()}`,
            ),
          ),
    );
  });
}

export async function prepareRenderApp(manifestPath, appDir, env = process.env) {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const url = new URL(manifest.url);
  if (
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    typeof manifest.token !== "string" ||
    !manifest.token ||
    /[\r\n\0]/.test(manifest.token) ||
    typeof manifest.commit !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(manifest.commit) ||
    typeof manifest.entrypoint !== "string" ||
    !manifest.entrypoint.trim() ||
    manifest.entrypoint.includes("\0")
  )
    throw new Error("Invalid Render app source manifest");
  const staging = await mkdtemp(join(tmpdir(), "qm-render-source-"));
  const gitEnv = {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: Bearer ${manifest.token}`,
    GIT_CONFIG_KEY_1: "http.followRedirects",
    GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_KEY_2: "credential.helper",
    GIT_CONFIG_VALUE_2: "",
  };
  try {
    await git(["init", "--quiet"], staging, gitEnv);
    await git(["fetch", "--quiet", "--no-tags", "--depth=1", url.toString(), manifest.commit], staging, gitEnv);
    await git(["checkout", "--quiet", "--detach", "FETCH_HEAD"], staging, gitEnv);
    if ((await git(["rev-parse", "HEAD"], staging, gitEnv)).trim() !== manifest.commit)
      throw new Error("Render app source does not match the selected commit");
    await rm(join(staging, ".git"), { recursive: true });
    await mkdir(appDir, { recursive: true });
    for (const entry of await readdir(appDir)) await rm(join(appDir, entry), { recursive: true, force: true });
    await cp(staging, appDir, { recursive: true, verbatimSymlinks: true });
    return manifest.entrypoint;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function runRenderApp({
  slot,
  manifestPath,
  appDir,
  dataDir = "/data",
  env = process.env,
  gatewayPort = 8080,
  appPort = 8081,
  shutdownGraceMs = SHUTDOWN_GRACE_MS,
  readinessSweepMs = READINESS_SWEEP_MS,
  onReady,
} = {}) {
  if (!manifestPath || !appDir) throw new Error("Render app runner requires manifestPath and appDir");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const gatewayToken = manifest.gatewayToken;
  if (typeof gatewayToken !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(gatewayToken))
    throw new Error("Render app requires a private gateway token");
  if (typeof manifest.readinessNonce !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(manifest.readinessNonce))
    throw new Error("Invalid Render app readiness nonce");
  const privileged = process.getuid?.() === 0;
  const user = previewUser(slot ?? 80);
  if (privileged) {
    const secret = await stat(manifestPath);
    if (secret.mode & 0o004 || secret.uid !== 0 || (secret.mode & 0o040 && secret.gid === user.gid))
      throw new Error(`Render app runner refuses a manifest the app user can read: ${manifestPath}`);
  }
  const entrypoint = await prepareRenderApp(manifestPath, appDir, env);
  const appEnv = {
    ...env,
    ...manifest.runtimeEnv,
    PORT: String(appPort),
    DATA_DIR: dataDir,
  };
  if (existsSync("/opt/app-venv/bin")) {
    appEnv.VIRTUAL_ENV = "/opt/app-venv";
    appEnv.PATH = `/opt/app-venv/bin:${appEnv.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"}`;
  }
  await mkdir(dataDir, { recursive: true });
  if (privileged) {
    appEnv.USER = user.name;
    appEnv.LOGNAME = user.name;
    appEnv.HOME = join(dirname(appDir), "home");
    appEnv.TMPDIR = join(dirname(appDir), "tmp");
    const own = async (dir) => {
      await lchown(dir, user.uid, user.gid);
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await own(path);
        else await lchown(path, user.uid, user.gid);
      }
    };
    await own(appDir);
    await chmod(appDir, 0o700);
    for (const dir of [appEnv.HOME, appEnv.TMPDIR]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
      await lchown(dir, user.uid, user.gid);
    }
    await grantSharedData(dataDir);
  }
  for (const key of Object.keys(appEnv))
    if (key.startsWith("GIT_CONFIG_") || key === "GIT_ASKPASS" || key === "SSH_ASKPASS") delete appEnv[key];
  let appReady = false;
  let stopping = false;
  let missed = 0;
  let sweep;
  const hexPort = appPort.toString(16).toUpperCase().padStart(4, "0");
  const v4Locals = new Set([`0100007F:${hexPort}`, `00000000:${hexPort}`]);
  const v6Locals = new Set([
    `00000000000000000000000000000000:${hexPort}`,
    `0000000000000000FFFF00000100007F:${hexPort}`,
  ]);
  const listening = async (timeoutMs) => {
    if (privileged) {
      const [tcp4, tcp6] = await Promise.all([
        readFile("/proc/net/tcp", "utf8"),
        readFile("/proc/net/tcp6", "utf8").catch((error) => {
          if (error.code === "ENOENT") return "";
          throw error;
        }),
      ]);
      const ownersFrom = (table, locals) =>
        table
          .split("\n")
          .map((line) => line.split(" ").filter(Boolean))
          .filter((fields) => locals.has(fields[1]) && fields[3] === "0A")
          .map((fields) => Number(fields[7]));
      const owners = [...ownersFrom(tcp4, v4Locals), ...ownersFrom(tcp6, v6Locals)];
      if (!owners.length || owners.some((uid) => uid !== user.uid)) return false;
    }
    return new Promise((settle) => {
      const socket = connect({ host: "127.0.0.1", port: appPort });
      const finish = (result) => {
        socket.destroy();
        settle(result);
      };
      socket.setTimeout(timeoutMs, () => finish(false));
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
    });
  };
  const server = createRenderAppGateway({
    token: gatewayToken,
    readinessNonce: manifest.readinessNonce,
    appPort,
    isReady: () => appReady,
  });
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((ready, reject) => {
    server.once("error", reject);
    server.listen(gatewayPort, "0.0.0.0", ready);
  });
  let child;
  let spawnError;
  let completion;
  const spawnApp = () => {
    spawnError = undefined;
    child = spawn("bash", ["-c", `umask 0002\n${entrypoint}`], {
      cwd: appDir,
      env: appEnv,
      stdio: "inherit",
      detached: true,
      ...(privileged ? { uid: user.uid, gid: user.gid } : {}),
    });
    completion = new Promise((resolveExit) => {
      child.on("error", (error) => {
        spawnError = error;
        resolveExit({ code: 1, signal: null });
      });
      child.on("exit", (code, signal) => resolveExit({ code, signal }));
    });
  };
  spawnApp();
  const stopWaiter = new AbortController();
  const forward = (signal) => {
    if (!child?.pid) return false;
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
      return false;
    }
  };
  let shutdown;
  let shutdownTimer;
  const stop = (signal) => {
    if (shutdown) return shutdown;
    stopping = true;
    appReady = false;
    stopWaiter.abort();
    clearInterval(sweep);
    server.closeIdleConnections?.();
    forward(signal);
    const deadline = Date.now() + shutdownGraceMs;
    shutdownTimer = setTimeout(() => {
      server.closeAllConnections?.();
      for (const socket of sockets) socket.destroy();
      forward("SIGKILL");
    }, shutdownGraceMs);
    shutdown = Promise.all([
      new Promise((done) => server.close(() => done())),
      (async () => {
        while (Date.now() < deadline && forward(0)) await delay(50);
        server.closeIdleConnections?.();
      })(),
    ]);
    return shutdown;
  };
  const term = () => {
    void stop("SIGTERM");
  };
  const interrupt = () => {
    void stop("SIGINT");
  };
  process.on("SIGTERM", term);
  process.on("SIGINT", interrupt);
  try {
    const deadline = Date.now() + 90_000;
    while (true) {
      if (spawnError) throw new Error(`Render app could not start: ${spawnError.message}`);
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(`Render app exited before it was ready (${child.signalCode ?? child.exitCode})`);
      if (await listening(1_000)) break;
      if (Date.now() >= deadline) throw new Error("Render app did not become ready");
      await delay(200);
    }
    appReady = !stopping;
    if (appReady) onReady?.();
    sweep = setInterval(async () => {
      if (stopping) return;
      try {
        if (await listening(1_000)) {
          missed = 0;
          appReady = !stopping;
        } else if (++missed >= READINESS_MISSES) appReady = false;
      } catch (error) {
        console.error("Render app readiness check failed", error instanceof Error ? error.message : String(error));
      }
    }, readinessSweepMs);
    sweep.unref();
    let backoffMs = 1_000;
    let startedAt = Date.now();
    for (;;) {
      const { code, signal } = await completion;
      if (stopping) return code ?? (signal === "SIGTERM" ? 143 : 1);
      appReady = false;
      missed = 0;
      if (Date.now() - startedAt >= 60_000) backoffMs = 1_000;
      if (spawnError) console.error(`Render app failed to spawn (${spawnError.message}), restarting in ${backoffMs}ms`);
      else console.error(`Render app exited (${signal ?? code}), restarting in ${backoffMs}ms`);
      try {
        await delay(backoffMs, undefined, { signal: stopWaiter.signal });
      } catch (error) {
        if (error?.name === "AbortError") return 0;
        throw error;
      }
      if (stopping) return 0;
      backoffMs = Math.min(30_000, backoffMs * 2);
      startedAt = Date.now();
      spawnApp();
      const restartDeadline = Date.now() + 90_000;
      let restartedReady = false;
      while (!stopping && Date.now() < restartDeadline) {
        if (spawnError || child.exitCode !== null || child.signalCode !== null) break;
        if (await listening(1_000)) {
          missed = 0;
          appReady = !stopping;
          restartedReady = true;
          break;
        }
        await delay(200);
      }
      if (!stopping && !restartedReady && !spawnError && child.exitCode === null && child.signalCode === null) {
        console.error("Render app did not become ready within 90s after restart");
      }
    }
  } finally {
    await stop("SIGTERM");
    forward("SIGKILL");
    await completion;
    clearTimeout(shutdownTimer);
    process.off("SIGTERM", term);
    process.off("SIGINT", interrupt);
  }
}

export function reportWebSocketError(operation, error) {
  console.error(`Render app WebSocket ${operation} failed`, {
    name: error.name,
    message: error.message,
    code: error.code ?? error.cause?.code,
    syscall: error.syscall,
  });
}

export function createRenderAppGateway({ token, readinessNonce, appPort = 8081, isReady = () => true }) {
  const authorized = (req) => {
    const value = req.headers["x-qm-render-app-token"];
    if (typeof value !== "string") return false;
    const [expiresAt, signature = ""] = value.split(".");
    if (!/^[0-9]{1,15}$/.test(expiresAt) || Number(expiresAt) <= Date.now()) return false;
    const expected = createHmac("sha256", token).update(expiresAt).digest("base64url");
    return (
      Buffer.byteLength(signature) === Buffer.byteLength(expected) &&
      timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
    );
  };
  const options = (req) => {
    const headers = { ...req.headers };
    delete headers["x-qm-render-app-token"];
    return {
      hostname: "127.0.0.1",
      port: appPort,
      method: req.method,
      path: req.url,
      headers,
    };
  };
  const server = createServer((req, res) => {
    if (req.url === "/__qm_ready") {
      const ready = isReady();
      const headers = { "cache-control": "no-store" };
      if (ready && authorized(req)) headers["x-qm-render-app-ready"] = readinessNonce;
      res.writeHead(ready ? 204 : 503, headers).end();
      return;
    }
    if (!authorized(req)) {
      res.writeHead(403).end();
      return;
    }
    if (!isReady()) {
      res.writeHead(503).end();
      return;
    }
    const upstream = request(options(req), (response) => {
      res.once("finish", () => {
        if (!server.listening) res.socket?.end();
      });
      res.writeHead(response.statusCode ?? 502, response.headers);
      response.on("aborted", () => res.destroy());
      response.pipe(res);
    });
    upstream.on("error", () => {
      if (req.aborted || res.destroyed) return;
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.on("aborted", () => upstream.destroy());
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", (error) => {
      reportWebSocketError("client transport", error);
      socket.destroy();
    });
    if (!authorized(req)) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    if (!isReady()) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      return;
    }
    const forwardRejection = (res) => {
      const response = new ServerResponse(req);
      response.assignSocket(socket);
      const onClientClose = () => res.destroy();
      socket.once("close", onClientClose);
      response.once("finish", () => {
        socket.off("close", onClientClose);
        socket.end();
      });
      response.on("error", (error) => {
        reportWebSocketError("forward rejection to client", error);
        socket.destroy();
      });
      res.once("aborted", () => socket.destroy());
      res.on("error", (error) => {
        reportWebSocketError("read upstream rejection", error);
        socket.destroy();
      });
      response.writeHead(res.statusCode ?? 502, { ...res.headers, connection: "close" });
      res.pipe(response);
    };
    const target = options(req);
    let upgraded = false;
    let clientClosed = false;
    const upstream = request(target);
    upstream.setTimeout(15_000, () => upstream.destroy(new Error("Upstream WebSocket handshake timed out")));
    upstream.on("error", (error) => {
      if (clientClosed || socket.destroyed) return;
      reportWebSocketError("upstream handshake", error);
      socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    });
    upstream.on("response", (res) => {
      upstream.setTimeout(0);
      forwardRejection(res);
    });
    upstream.on("upgrade", (res, connection, upstreamHead) => {
      upstream.setTimeout(0);
      upgraded = true;
      socket.write(
        `HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\n${Object.entries(res.headers)
          .flatMap(([key, value]) => (Array.isArray(value) ? value : [value]).map((part) => `${key}: ${part}\r\n`))
          .join("")}\r\n`,
      );
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) connection.write(head);
      socket.on("error", () => connection.destroy());
      socket.on("close", () => connection.end());
      connection.on("error", (error) => {
        reportWebSocketError("upstream transport", error);
        socket.destroy();
      });
      connection.on("close", () => socket.end());
      socket.pipe(connection).pipe(socket);
    });
    socket.on("end", () => {
      clientClosed = true;
      if (!upgraded) {
        upstream.destroy();
        socket.end();
      }
    });
    socket.on("close", () => {
      clientClosed = true;
      upstream.destroy();
    });
    upstream.end();
  });
  return server;
}
