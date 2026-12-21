import { fork } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { open, readFile, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runRenderApp } from "./lifecycle.mjs";
import { reportError } from "./source.mjs";

export { runRenderApp };
export { chownTree, prepareRenderApp } from "./source.mjs";
export { createRenderAppGateway } from "./gateway.mjs";
export const GATEWAY_UNAVAILABLE_EXIT = 75;

const realPath = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};
const script = realPath(fileURLToPath(import.meta.url));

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
