import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { chmod, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { grantSharedData, previewUser, runRenderApp, SHUTDOWN_GRACE_MS } from "./start.mjs";

const realPath = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

const script = realPath(fileURLToPath(import.meta.url));

export async function runPreviewSlot({
  action,
  port,
  rootDir = dirname(script),
  dataDir = "/data",
  gatewayPort = Number(port),
  appPort = 8081 + Number(port) - 80,
  env = process.env,
}) {
  if (port !== "80" && port !== "81") throw new Error("Invalid Render preview port");
  const dir = join(rootDir, port);
  const pidFile = join(dir, "runner.pid");
  const expectedUid = process.getuid?.() ?? 0;

  async function matchesRunner(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false;
    try {
      const info = await stat(`/proc/${pid}`);
      if (info.uid !== expectedUid) return false;
      const args = (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").filter(Boolean);
      const index = args.indexOf(script);
      return (
        index >= 1 &&
        args[index + 1] === "run" &&
        args[index + 2] === port &&
        (args[index + 3] === undefined || args[index + 3] === rootDir)
      );
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ESRCH" || error.code === "EACCES") return false;
      throw error;
    }
  }

  async function runnerPid() {
    try {
      const pid = Number(await readFile(pidFile, "utf8"));
      if (await matchesRunner(pid)) return pid;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const entries = await readdir("/proc").catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      const pid = Number(entry);
      if (String(pid) !== entry) continue;
      if (await matchesRunner(pid)) return pid;
    }
    return null;
  }

  async function grantData() {
    if (expectedUid !== 0) return;
    await stat(dataDir).then(
      () => grantSharedData(dataDir),
      (error) => {
        if (error.code !== "ENOENT") throw error;
      },
    );
  }

  async function retire({ grant = true } = {}) {
    const pid = await runnerPid();
    if (pid) {
      try {
        process.kill(pid, "SIGTERM");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
    const deadline = Date.now() + SHUTDOWN_GRACE_MS + 2_000;
    while ((await runnerPid()) && Date.now() < deadline) await sleep(50);
    if (expectedUid === 0) {
      const { uid, gid } = previewUser(Number(port));
      await promisify(execFile)("/bin/sh", ["-c", "kill -9 -1 2>/dev/null || true"], { uid, gid });
    }
    const stuck = await runnerPid();
    if (stuck) {
      try {
        process.kill(stuck, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
      const killDeadline = Date.now() + 2_000;
      while ((await runnerPid()) && Date.now() < killDeadline) await sleep(50);
    }
    if (await runnerPid()) throw new Error(`Previous preview runner on port ${port} did not stop`);
    if (grant) await grantData();
  }

  if (action === "retire") {
    await retire();
  } else if (action === "grant") {
    await grantData();
  } else if (action === "start") {
    await retire({ grant: false });
    if (expectedUid === 0 && gatewayPort < 1024) {
      await writeFile("/proc/sys/net/ipv4/ip_unprivileged_port_start", "1024\n");
    }
    await rm(dir, { recursive: true, force: true });
    await rename(`${dir}.next`, dir);
    await chmod(dir, 0o711);
    const log = await open(`${dir}.log`, "a", 0o600);
    try {
      const child = fork(script, ["run", port, rootDir, String(gatewayPort), String(appPort), dataDir], {
        detached: true,
        env,
        execArgv: [],
        stdio: ["ignore", log.fd, log.fd, "ipc"],
      });
      const ready = Promise.race([
        once(child, "message"),
        once(child, "exit").then(([code, signal]) => {
          throw new Error(`Preview runner exited (${signal ?? code})`);
        }),
      ]);
      if (child.pid) await writeFile(pidFile, String(child.pid), { mode: 0o600 });
      await ready;
      child.disconnect();
      child.unref();
    } finally {
      await log.close();
    }
  } else if (action === "run") {
    try {
      await writeFile(pidFile, String(process.pid), { mode: 0o600 });
      process.exitCode = await runRenderApp({
        slot: Number(port),
        manifestPath: join(dir, "app.json"),
        appDir: join(dir, "app"),
        dataDir,
        env,
        gatewayPort,
        appPort,
        onReady: () => {
          if (process.connected) process.send("ready");
        },
      });
    } catch (error) {
      console.error("Render preview startup failed:", error);
      process.exitCode = 1;
    }
  } else throw new Error("Invalid Render preview runner action");
}

if (process.argv[1] && realPath(process.argv[1]) === script) {
  const [action, port, rootDir, rawGatewayPort, rawAppPort, rawDataDir] = process.argv.slice(2);
  await runPreviewSlot({
    action,
    port,
    ...(rootDir ? { rootDir } : {}),
    ...(rawDataDir ? { dataDir: rawDataDir } : {}),
    ...(rawGatewayPort ? { gatewayPort: Number(rawGatewayPort) } : {}),
    ...(rawAppPort ? { appPort: Number(rawAppPort) } : {}),
  });
}
