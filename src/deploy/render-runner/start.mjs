import { fork, spawn } from "node:child_process";
import { createHmac, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { existsSync, realpathSync } from "node:fs";
import {
  chmod,
  cp,
  lchown,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, request, ServerResponse } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const SHUTDOWN_GRACE_MS = 20_000;
export const GATEWAY_UNAVAILABLE_EXIT = 75;
const READINESS_SWEEP_MS = 5_000;
const READINESS_MISSES = 3;
const STARTUP_TIMEOUT_MS = 90_000;
const STARTUP_LOG_BYTES = 4_000;
const APP_UID = 10001;
const APP_GID = 10001;

const realPath = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

const script = realPath(fileURLToPath(import.meta.url));
const reportError = (stage, error) =>
  console.error(`Render app runner ${stage} failed:`, error instanceof Error ? error.message : String(error));

export async function chownTree(root, uid, gid) {
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (info.isSymbolicLink()) continue;
    if (info.uid !== uid || info.gid !== gid) {
      try {
        await lchown(current, uid, gid);
      } catch (error) {
        if (error.code === "EPERM" || error.code === "EOPNOTSUPP") {
          reportError(`chown ${current}`, error);
          return;
        }
        if (error.code !== "ENOENT") throw error;
      }
    }
    if (!info.isDirectory()) continue;
    const entries = await readdir(current).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) stack.push(join(current, entry));
  }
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

async function readManifest(manifestPath, privileged) {
  if (privileged) {
    const secret = await stat(manifestPath);
    if (secret.mode & 0o004 || secret.uid !== 0 || (secret.mode & 0o040 && secret.gid === APP_GID))
      throw new Error(`Render app runner refuses a manifest the app user can read: ${manifestPath}`);
  }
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
  return manifest;
}

export async function prepareRenderApp(manifestPath, appDir, env = process.env) {
  const manifest = await readManifest(manifestPath, false);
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
    await git(["fetch", "--quiet", "--no-tags", "--depth=1", manifest.url, manifest.commit], staging, gitEnv);
    await git(["checkout", "--quiet", "--detach", "FETCH_HEAD"], staging, gitEnv);
    if ((await git(["rev-parse", "HEAD"], staging, gitEnv)).trim() !== manifest.commit)
      throw new Error("Render app source does not match the selected commit");
    await rm(join(staging, ".git"), { recursive: true });
    await mkdir(appDir, { recursive: true });
    for (const entry of await readdir(appDir)) await rm(join(appDir, entry), { recursive: true, force: true });
    await cp(staging, appDir, { recursive: true, verbatimSymlinks: true });
    return manifest.entrypoint;
  } finally {
    await rm(staging, { recursive: true, force: true }).catch((error) =>
      reportError("remove staging directory", error),
    );
  }
}

async function readTail(filePath, maxBytes = STARTUP_LOG_BYTES) {
  let handle;
  try {
    handle = await open(filePath, "r");
    const { size } = await handle.stat();
    const length = Math.min(size, maxBytes);
    if (length === 0) return "";
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, size - length);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return "";
    reportError(`read startup log ${filePath}`, error);
    return `(failed to read startup log: ${error instanceof Error ? error.message : String(error)})`;
  } finally {
    await handle?.close().catch((error) => reportError(`close startup log ${filePath}`, error));
  }
}

async function linkCurrentLog(rootDir, slotName) {
  const linkPath = join(rootDir, "current.log");
  const tempPath = join(rootDir, `.current.log.${process.pid}.${Date.now()}`);
  await symlink(join("slots", `${slotName}.log`), tempPath);
  await rename(tempPath, linkPath);
}

function tcpListening(appPort, timeoutMs) {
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
}

async function startAppSlot({
  slotName,
  slotDir,
  logPath,
  manifestPath,
  dataDir,
  env,
  appPort,
  privileged,
  shutdownGraceMs,
  readinessSweepMs,
  startupTimeoutMs,
}) {
  const manifest = await readManifest(manifestPath, privileged);
  if (typeof manifest.gatewayToken !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(manifest.gatewayToken))
    throw new Error("Render app requires a private gateway token");
  if (typeof manifest.readinessNonce !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(manifest.readinessNonce))
    throw new Error("Invalid Render app readiness nonce");

  await rm(slotDir, { recursive: true, force: true });
  await mkdir(slotDir, { recursive: true, mode: 0o711 });
  const appDir = join(slotDir, "app");
  const homeDir = join(slotDir, "home");
  const tmpDir = join(slotDir, "tmp");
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
    appEnv.USER = "app";
    appEnv.LOGNAME = "app";
    appEnv.HOME = homeDir;
    appEnv.TMPDIR = tmpDir;
    await chownTree(appDir, APP_UID, APP_GID);
    await chmod(appDir, 0o700);
    for (const dir of [homeDir, tmpDir]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700);
      await lchown(dir, APP_UID, APP_GID);
    }
    const dataInfo = await lstat(dataDir);
    if (dataInfo.uid !== APP_UID || dataInfo.gid !== APP_GID) await chownTree(dataDir, APP_UID, APP_GID);
  }
  for (const key of Object.keys(appEnv))
    if (key.startsWith("GIT_CONFIG_") || key === "GIT_ASKPASS" || key === "SSH_ASKPASS") delete appEnv[key];

  await writeFile(logPath, "", { mode: 0o600 });
  const log = await open(logPath, "a", 0o600);
  let child;
  let spawnError;
  let completion;
  let ready = false;
  let stopping = false;
  let missed = 0;
  let sweep;
  let supervision;
  let shutdown;
  const stopWaiter = new AbortController();

  const spawnApp = () => {
    spawnError = undefined;
    child = spawn("bash", ["-c", entrypoint], {
      cwd: appDir,
      env: appEnv,
      stdio: ["ignore", log.fd, log.fd],
      detached: true,
      ...(privileged ? { uid: APP_UID, gid: APP_GID } : {}),
    });
    completion = new Promise((resolveExit) => {
      child.on("error", (error) => {
        spawnError = error;
        resolveExit({ code: 1, signal: null });
      });
      child.on("exit", (code, signal) => resolveExit({ code, signal }));
    });
  };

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

  const stop = (signal = "SIGTERM") => {
    if (shutdown) return shutdown;
    stopping = true;
    ready = false;
    stopWaiter.abort();
    clearInterval(sweep);
    forward(signal);
    const deadline = Date.now() + shutdownGraceMs;
    shutdown = (async () => {
      while (Date.now() < deadline && forward(0)) await delay(50);
      forward("SIGKILL");
      await completion;
      await supervision;
      await log.close();
    })();
    return shutdown;
  };

  const effectiveStartupTimeoutMs =
    typeof manifest.startupTimeoutMs === "number" &&
    Number.isFinite(manifest.startupTimeoutMs) &&
    manifest.startupTimeoutMs > 0
      ? manifest.startupTimeoutMs
      : startupTimeoutMs;
  spawnApp();
  try {
    const deadline = Date.now() + effectiveStartupTimeoutMs;
    while (true) {
      if (spawnError) throw new Error(`Render app could not start: ${spawnError.message}`);
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(`Render app exited before it was ready (${child.signalCode ?? child.exitCode})`);
      if (await tcpListening(appPort, 1_000)) break;
      if (Date.now() >= deadline)
        throw new Error(`Render app did not become ready within ${effectiveStartupTimeoutMs}ms`);
      await delay(200);
    }
    ready = !stopping;
  } catch (error) {
    await stop("SIGTERM").catch((stopError) => reportError("stop failed candidate", stopError));
    throw error;
  }

  sweep = setInterval(async () => {
    if (stopping) return;
    try {
      if (await tcpListening(appPort, 1_000)) {
        missed = 0;
        ready = !stopping;
      } else if (++missed >= READINESS_MISSES) ready = false;
    } catch (error) {
      console.error("Render app readiness check failed", error instanceof Error ? error.message : String(error));
    }
  }, readinessSweepMs);
  sweep.unref();

  supervision = (async () => {
    let backoffMs = 1_000;
    let startedAt = Date.now();
    for (;;) {
      const { code, signal } = await completion;
      if (stopping) return;
      ready = false;
      missed = 0;
      if (Date.now() - startedAt >= 60_000) backoffMs = 1_000;
      if (spawnError) console.error(`Render app failed to spawn (${spawnError.message}), restarting in ${backoffMs}ms`);
      else console.error(`Render app exited (${signal ?? code}), restarting in ${backoffMs}ms`);
      try {
        await delay(backoffMs, undefined, { signal: stopWaiter.signal });
      } catch (error) {
        if (error?.name === "AbortError") return;
        throw error;
      }
      if (stopping) return;
      backoffMs = Math.min(30_000, backoffMs * 2);
      startedAt = Date.now();
      spawnApp();
      const restartDeadline = Date.now() + effectiveStartupTimeoutMs;
      let restartedReady = false;
      while (!stopping && Date.now() < restartDeadline) {
        if (spawnError || child.exitCode !== null || child.signalCode !== null) break;
        if (await tcpListening(appPort, 1_000)) {
          missed = 0;
          ready = !stopping;
          restartedReady = true;
          break;
        }
        await delay(200);
      }
      if (!stopping && !restartedReady && !spawnError && child.exitCode === null && child.signalCode === null)
        console.error("Render app did not become ready after restart");
    }
  })();

  return {
    slotName,
    slotDir,
    appPort,
    token: manifest.gatewayToken,
    readinessNonce: manifest.readinessNonce,
    logPath,
    isReady: () => ready,
    stop,
  };
}

export async function runRenderApp({
  manifestPath,
  rootDir = dirname(manifestPath),
  dataDir = "/data",
  env = process.env,
  gatewayPort = 80,
  appPortA = 8081,
  appPortB = 8082,
  shutdownGraceMs = SHUTDOWN_GRACE_MS,
  readinessSweepMs = READINESS_SWEEP_MS,
  startupTimeoutMs = STARTUP_TIMEOUT_MS,
  onReady,
} = {}) {
  if (!manifestPath) throw new Error("Render app runner requires manifestPath");
  const privileged = process.getuid?.() === 0;
  const slotsDir = join(rootDir, "slots");
  await mkdir(slotsDir, { recursive: true, mode: 0o711 });

  let active;
  let gatewayReady = false;
  let stopping = false;
  let reloading = false;
  const server = createRenderAppGateway(() => ({
    token: active?.token ?? "",
    readinessNonce: active?.readinessNonce ?? "",
    appPort: active?.appPort ?? appPortA,
    isReady: () => Boolean(gatewayReady && !stopping && active?.isReady()),
  }));
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((ready, reject) => {
    const onError = (error) => reject(error);
    server.once("error", onError);
    server.listen(gatewayPort, "0.0.0.0", () => {
      server.off("error", onError);
      ready();
    });
  });

  const sockPath = join(rootDir, "control.sock");
  let control;
  try {
    active = await startAppSlot({
      slotName: "a",
      slotDir: join(slotsDir, "a"),
      logPath: join(slotsDir, "a.log"),
      manifestPath,
      dataDir,
      env,
      appPort: appPortA,
      privileged,
      shutdownGraceMs,
      readinessSweepMs,
      startupTimeoutMs,
    });
    await linkCurrentLog(rootDir, "a");

    await rm(sockPath, { force: true });
    control = createServer(async (req, res) => {
      if (req.method !== "POST" || req.url !== "/reload") {
        res.writeHead(404).end();
        return;
      }
      if (stopping || reloading) {
        res
          .writeHead(409, { "content-type": "application/json" })
          .end(JSON.stringify({ error: "Reload already in progress" }));
        return;
      }
      reloading = true;
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const nextManifestPath = typeof body.manifestPath === "string" ? body.manifestPath : "";
        if (!nextManifestPath) {
          res
            .writeHead(400, { "content-type": "application/json" })
            .end(JSON.stringify({ error: "manifestPath is required" }));
          return;
        }
        const nextSlot = active.slotName === "a" ? "b" : "a";
        const nextPort = nextSlot === "a" ? appPortA : appPortB;
        const nextSlotDir = join(slotsDir, nextSlot);
        const nextLogPath = join(slotsDir, `${nextSlot}.log`);
        try {
          const candidate = await startAppSlot({
            slotName: nextSlot,
            slotDir: nextSlotDir,
            logPath: nextLogPath,
            manifestPath: nextManifestPath,
            dataDir,
            env,
            appPort: nextPort,
            privileged,
            shutdownGraceMs,
            readinessSweepMs,
            startupTimeoutMs,
          });
          if (stopping) {
            await candidate.stop("SIGTERM");
            await rm(nextSlotDir, { recursive: true, force: true }).catch((error) =>
              reportError("remove aborted candidate slot", error),
            );
            res
              .writeHead(503, { "content-type": "application/json" })
              .end(JSON.stringify({ error: "Runner is shutting down" }));
            return;
          }
          const previous = active;
          active = candidate;
          await linkCurrentLog(rootDir, nextSlot);
          await previous.stop("SIGTERM");
          await rm(previous.slotDir, { recursive: true, force: true }).catch((error) =>
            reportError("remove retired slot", error),
          );
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ ok: true, slot: nextSlot, nonce: candidate.readinessNonce }));
        } catch (error) {
          const logExcerpt = await readTail(nextLogPath);
          await rm(nextSlotDir, { recursive: true, force: true }).catch((rmError) =>
            reportError("remove failed candidate slot", rmError),
          );
          res.writeHead(500, { "content-type": "application/json" }).end(
            JSON.stringify({
              error: error instanceof Error ? error.message : String(error),
              logExcerpt,
            }),
          );
        }
      } catch (error) {
        res
          .writeHead(400, { "content-type": "application/json" })
          .end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      } finally {
        reloading = false;
      }
    });
    await new Promise((ready, reject) => {
      const onError = (error) => reject(error);
      control.once("error", onError);
      control.listen(sockPath, () => {
        control.off("error", onError);
        ready();
      });
    });
    await chmod(sockPath, 0o600);
  } catch (error) {
    server.closeAllConnections?.();
    for (const socket of sockets) socket.destroy();
    await new Promise((closed) => server.close(() => closed()));
    if (control) await new Promise((closed) => control.close(() => closed()));
    if (active)
      await active.stop("SIGTERM").catch((stopError) => reportError("stop slot on startup failure", stopError));
    await rm(sockPath, { force: true }).catch((rmError) =>
      reportError("remove control socket on startup failure", rmError),
    );
    throw error;
  }

  let shutdown;
  let shutdownTimer;
  const done = new Promise((resolveDone) => {
    const stop = (signal) => {
      if (shutdown) return shutdown;
      stopping = true;
      server.closeIdleConnections?.();
      shutdownTimer = setTimeout(() => {
        server.closeAllConnections?.();
        for (const socket of sockets) socket.destroy();
      }, shutdownGraceMs);
      let exitCode = 0;
      shutdown = Promise.all([
        new Promise((closed) => server.close(() => closed())),
        new Promise((closed) => control.close(() => closed())),
        active.stop(signal).catch((error) => {
          exitCode = 1;
          reportError("stop active slot on shutdown", error);
        }),
      ]).finally(async () => {
        clearTimeout(shutdownTimer);
        process.off("SIGTERM", term);
        process.off("SIGINT", interrupt);
        await rm(sockPath, { force: true }).catch((rmError) =>
          reportError("remove control socket on shutdown", rmError),
        );
        resolveDone(exitCode);
      });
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
  });

  gatewayReady = true;
  onReady?.();
  return done;
}

export async function reloadRenderApp(manifestPath, rootDir = dirname(manifestPath)) {
  const sockPath = join(rootDir, "control.sock");
  return new Promise((resolveReload, rejectReload) => {
    const req = request(
      {
        socketPath: sockPath,
        path: "/reload",
        method: "POST",
        headers: { "content-type": "application/json" },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let body;
          try {
            body = text ? JSON.parse(text) : {};
          } catch {
            body = { error: text };
          }
          if (res.statusCode === 200) resolveReload(body);
          else {
            const error = new Error(body.error || `Reload failed (HTTP ${res.statusCode})`);
            if (typeof body.logExcerpt === "string") error.logExcerpt = body.logExcerpt;
            rejectReload(error);
          }
        });
      },
    );
    req.on("error", (error) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") error.gatewayUnavailable = true;
      rejectReload(error);
    });
    req.end(JSON.stringify({ manifestPath }));
  });
}

export function reportWebSocketError(operation, error) {
  console.error(`Render app WebSocket ${operation} failed`, {
    name: error.name,
    message: error.message,
    code: error.code ?? error.cause?.code,
    syscall: error.syscall,
  });
}

export function createRenderAppGateway(getTarget) {
  const authorized = (req, token) => {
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
  const options = (req, appPort) => {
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
    const { token, readinessNonce, appPort, isReady } = getTarget();
    if (req.url === "/__qm_ready") {
      const ready = isReady();
      const headers = { "cache-control": "no-store" };
      if (ready && authorized(req, token)) headers["x-qm-render-app-ready"] = readinessNonce;
      res.writeHead(ready ? 204 : 503, headers).end();
      return;
    }
    if (!authorized(req, token)) {
      res.writeHead(403).end();
      return;
    }
    if (!isReady()) {
      res.writeHead(503).end();
      return;
    }
    const upstream = request(options(req, appPort), (response) => {
      res.once("finish", () => {
        if (!server.listening) res.socket?.end();
      });
      res.writeHead(response.statusCode ?? 502, response.headers);
      response.on("aborted", () => res.destroy());
      response.pipe(res);
    });
    upstream.on("error", (error) => {
      if (req.aborted || res.destroyed) return;
      reportError("upstream HTTP request", error);
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.on("aborted", () => upstream.destroy());
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  server.on("upgrade", (req, socket, head) => {
    const { token, appPort, isReady } = getTarget();
    socket.on("error", (error) => {
      reportWebSocketError("client transport", error);
      socket.destroy();
    });
    if (!authorized(req, token)) {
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
    const target = options(req, appPort);
    let upgraded = false;
    let clientClosed = false;
    const upstream = request(target);
    upstream.on("error", (error) => {
      if (clientClosed || socket.destroyed) return;
      reportWebSocketError("upstream handshake", error);
      socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    });
    upstream.on("response", (res) => {
      forwardRejection(res);
    });
    upstream.on("upgrade", (res, connection, upstreamHead) => {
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

export async function runRunnerCommand({
  action,
  manifestPath,
  rootDir = dirname(manifestPath),
  gatewayPort = 80,
  appPortA = 8081,
  appPortB = 8082,
  dataDir = "/data",
  env = process.env,
}) {
  if (action === "launch") {
    if ((process.getuid?.() ?? 0) === 0 && gatewayPort < 1024) {
      const sysctlPath = "/proc/sys/net/ipv4/ip_unprivileged_port_start";
      const currentStart = Number((await readFile(sysctlPath, "utf8")).trim());
      if (!Number.isFinite(currentStart) || currentStart < 1024) await writeFile(sysctlPath, "1024\n");
    }
    const log = await open(join(rootDir, "runner.log"), "a", 0o600);
    try {
      const child = fork(
        script,
        ["serve", manifestPath, rootDir, String(gatewayPort), String(appPortA), String(appPortB), dataDir],
        {
          detached: true,
          env,
          execArgv: [],
          stdio: ["ignore", log.fd, log.fd, "ipc"],
        },
      );
      const [message] = await Promise.race([
        once(child, "message"),
        once(child, "exit").then(([code, signal]) => {
          throw new Error(`Render app runner exited (${signal ?? code})`);
        }),
      ]);
      if (message && typeof message === "object" && typeof message.error === "string") throw new Error(message.error);
      child.disconnect();
      child.unref();
    } finally {
      await log.close().catch((error) => reportError("close launch log", error));
    }
  } else if (action === "serve") {
    try {
      process.exitCode = await runRenderApp({
        manifestPath,
        rootDir,
        dataDir,
        env,
        gatewayPort,
        appPortA,
        appPortB,
        onReady: () => {
          if (process.connected) process.send("ready");
        },
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error("Render app startup failed:", error);
      if (process.connected) process.send({ error: detail });
      process.exitCode = 1;
    }
  } else if (action === "reload") {
    try {
      await reloadRenderApp(manifestPath, rootDir);
    } catch (error) {
      if (error.gatewayUnavailable) {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = GATEWAY_UNAVAILABLE_EXIT;
        return;
      }
      process.stdout.write(
        JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
          ...(typeof error.logExcerpt === "string" ? { logExcerpt: error.logExcerpt } : {}),
        }),
      );
      process.exitCode = 1;
    }
  } else {
    throw new Error("Invalid Render runner action");
  }
}

if (process.argv[1] && realPath(process.argv[1]) === script) {
  const [action, manifestPath, rootDir, rawGatewayPort, rawAppPortA, rawAppPortB, rawDataDir] = process.argv.slice(2);
  await runRunnerCommand({
    action,
    manifestPath,
    ...(rootDir ? { rootDir } : {}),
    ...(rawGatewayPort ? { gatewayPort: Number(rawGatewayPort) } : {}),
    ...(rawAppPortA ? { appPortA: Number(rawAppPortA) } : {}),
    ...(rawAppPortB ? { appPortB: Number(rawAppPortB) } : {}),
    ...(rawDataDir ? { dataDir: rawDataDir } : {}),
  });
}
