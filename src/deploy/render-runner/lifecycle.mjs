import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lchown, lstat, mkdir, open, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, get } from "node:http";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRenderAppGateway } from "./gateway.mjs";
import { APP_UID, APP_GID, chownTree, checkout, readManifest, reportError } from "./source.mjs";

const SHUTDOWN_GRACE_MS = 20_000;
const READINESS_SWEEP_MS = 5_000;
const SHARED_APP_HTTP_PROBE_MS = 2_000;
const READINESS_MISSES = 3;
const STARTUP_TIMEOUT_MS = 90_000;
const STARTUP_LOG_BYTES = 4_000;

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

function startupStatus(port, timeoutMs) {
  return new Promise((settle) => {
    const signal = AbortSignal.timeout(Math.max(1, timeoutMs));
    const req = get({ hostname: "127.0.0.1", port, agent: false, signal }, (res) => {
      res.destroy();
      settle(res.statusCode);
    });
    req.on("error", (error) => settle(error));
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
  const entrypoint = await checkout(manifest, appDir, env);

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
    let lastFailure;
    while (Date.now() < deadline) {
      if (spawnError) throw new Error(`Render app could not start: ${spawnError.message}`);
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(`Render app exited before it was ready (${child.signalCode ?? child.exitCode})`);
      const status = await startupStatus(appPort, Math.min(SHARED_APP_HTTP_PROBE_MS, deadline - Date.now()));
      if (typeof status === "number" && status < 500) {
        ready = !stopping;
        break;
      }
      const remaining = deadline - Date.now();
      if (!lastFailure || remaining > 0 || typeof status === "number")
        lastFailure = status instanceof Error ? status : new Error(`HTTP ${status}`);
      if (remaining > 0) {
        const waitMs = typeof status === "number" ? readinessSweepMs : 200;
        await delay(Math.min(waitMs, Math.max(1, Math.floor(remaining / 2))));
      }
    }
    if (!ready)
      throw new Error(
        `Render app did not become ready within ${effectiveStartupTimeoutMs}ms (${lastFailure?.message ?? "startup deadline expired"})`,
        { cause: lastFailure },
      );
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
  const isReady = () => Boolean(gatewayReady && !stopping && active?.isReady());
  const server = createRenderAppGateway(() => ({
    token: active?.token ?? "",
    readinessNonce: active?.readinessNonce ?? "",
    appPort: active?.appPort ?? appPortA,
    isReady,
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
      if (req.method === "GET" && req.url === "/ready") {
        res.end(isReady() ? active.readinessNonce : "unready");
        return;
      }
      if (req.method === "GET" && req.url === "/reload") {
        res.end(reloading ? "reloading" : active.readinessNonce);
        return;
      }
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
