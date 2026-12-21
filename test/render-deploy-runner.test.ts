import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { chmod, chown, cp, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { createApp } from "../src/api/app.ts";
import { createServer } from "../src/api/server.ts";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import {
  createRenderDeployArtifacts,
  type StoredRenderDeployCredential,
} from "../src/deploy/render-deploy-artifacts.ts";
import type { DeployGitArchive } from "../src/deploy/deploy-git-store.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { verifyDeployGitAccess } from "../src/deploy/access-token.ts";
import { renderGatewayToken } from "../src/deploy/render-deploy-provider.ts";
import { scopeId } from "../src/types.ts";
import { createServer as createHttpServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { Duplex } from "node:stream";
import { singleProcessDeps } from "./support/single-process.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { testDeployBackings, testMap, testDatabaseUrl } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { freePort } from "../scripts/dev/lib/proc.ts";
import { testCore } from "./support/build-app.ts";

const runner = new URL(process.env.QM_RENDER_RUNNER_MODULE ?? "../src/deploy/render-runner/start.mjs", import.meta.url);
const { prepareRenderApp, runRenderApp, createRenderAppGateway, chownTree } = await import(runner.href);
const signingSecret = "render-runner-secret".repeat(3);

async function fixture(t: TestContext, appSource?: string, entrypoint = "node app.cjs") {
  const root = await mkdtemp(join(tmpdir(), "qm-render-runner-"));
  await chmod(root, 0o755);
  const backings = testDeployBackings();
  const { deployments: publishedApps, drafts } = backings;
  const archiveStore = testMap<DeployGitArchive>();
  const credentials = testMap<StoredRenderDeployCredential>();
  const gitDir = join(root, "writer");
  const deployStore = createDeployStore({
    deployments: publishedApps,
    drafts,
    thumbnails: backings.thumbnails,
    git: { repoRoot: gitDir, archiveStore },
    pg: backings.pg,
  });
  const d = await deployStore.create({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    snapshotDir: "/unused",
    entrypoint,
    files: [
      {
        path: "app.cjs",
        data:
          appSource ??
          `const result = { version: 1, port: process.env.PORT, secret: process.env.APP_SECRET, git: process.env.GIT_CONFIG_VALUE_0, dataDir: process.env.DATA_DIR };
const write = () => require("node:fs").writeFileSync("result.json", JSON.stringify(result));
write();
require("node:http").createServer((req,res)=> {
  if (req.url === "/__qa_exit") res.on("finish", () => setImmediate(() => process.exit(23)));
  res.end("ready");
}).listen(Number(process.env.PORT),"127.0.0.1");
const bypass = require("node:net").createServer();
bypass.on("error", error => { result.gatewayPortBlocked = error.code === "EADDRINUSE"; write(); });
bypass.listen(Number(process.env.QM_QA_GATEWAY_PORT), "0.0.0.0");`,
      },
      { path: "old.txt", data: "old version" },
    ],
  });
  let base = "";
  const artifacts = createRenderDeployArtifacts({
    get baseUrl() {
      return base;
    },
    signingSecret,
    store: credentials,
    deployStore,
  });
  const readerStore = createDeployStore({
    deployments: publishedApps,
    drafts,
    thumbnails: backings.thumbnails,
    git: { repoRoot: join(root, "reader"), archiveStore },
    pg: backings.pg,
  });
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()));
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore: readerStore,
    provider: {
      profile: { managedScaleToZero: false },
      apply: async () => ({ host: "unused", port: 8080 }),
      destroy: async (publishedApp) => artifacts.revoke(publishedApp.id),
    },
    deployDir: join(root, "deploy"),
    acl,
    auditLog: { record() {}, events: async () => [], tail: async () => [] },
  });
  const identity = createIdentityService(testMap(), { externalMembers: testMap() });
  const app = createApp({
    deploy,
    appGitPrincipals: artifacts,
    acl,
    identity,
    directory: createPostgresDirectoryStore(testDatabaseUrl()),
    sessions: createPostgresSessionStore(backings.databaseUrl),
  } as unknown as Parameters<typeof createApp>[0]);
  const server = createServer(app, {
    ...testCore(),
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    signingSecret,
    identity,
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  return { root, base, d, deployStore, deploy, artifacts, credentials, gitDir, app };
}

async function runUntilReadyThenExit(input: {
  manifestPath: string;
  rootDir: string;
  dataDir: string;
  env: NodeJS.ProcessEnv;
  gatewayPort: number;
  appPortA: number;
  appPortB: number;
}) {
  const manifest = JSON.parse(await readFile(input.manifestPath, "utf8"));
  const running: Promise<number> = runRenderApp(input);
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
  const readiness = async () => {
    for (;;) {
      signal.throwIfAborted();
      const response = await fetch(`http://127.0.0.1:${input.gatewayPort}/__qm_ready`, {
        headers: { "x-qm-render-app-token": renderGatewayToken(manifest.gatewayToken, Date.now() + 60_000) },
        signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
      }).catch(() => null);
      await response?.body?.cancel();
      if (response?.status === 204) {
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal(response.headers.get("x-qm-render-app-ready"), manifest.readinessNonce ?? null);
        return;
      }
      await delay(50, undefined, { signal });
    }
  };
  try {
    await Promise.race([
      readiness(),
      running.then((code) => {
        throw new Error(`Render runner exited before readiness (${code})`);
      }),
    ]);
    const response = await fetch(`http://127.0.0.1:${input.gatewayPort}/__qa_exit`, {
      headers: { "x-qm-render-app-token": renderGatewayToken(manifest.gatewayToken, Date.now() + 60_000) },
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200);
    await response.body?.cancel();
    await delay(1_200);
    await readiness();
    process.emit("SIGTERM", "SIGTERM");
    return await running;
  } finally {
    controller.abort();
  }
}

async function startApp(
  t: TestContext,
  appSource: string,
  entrypoint?: string,
  options: {
    shutdownGraceMs?: number;
    readinessSweepMs?: number;
    beforeStart?: (manifestPath: string) => Promise<void>;
    manifest?: Record<string, unknown>;
  } = {},
) {
  const { beforeStart, manifest: extra, ...runnerOptions } = options;
  const f = await fixture(t, appSource, entrypoint);
  const manifest = await f.artifacts.prepare(f.d, f.d.versions[0]!);
  const manifestPath = join(f.root, "artifact.json");
  await writeFile(
    manifestPath,
    JSON.stringify({
      ...manifest,
      gatewayToken: "a".repeat(43),
      readinessNonce: "n".repeat(43),
      runtimeEnv: { QM_TEST_MANIFEST: manifestPath },
      ...extra,
    }),
  );
  await chmod(manifestPath, 0o600);
  await beforeStart?.(manifestPath);
  const gatewayPort = await freePort();
  const appPortA = await freePort();
  const appPortB = await freePort();
  const running: Promise<number> = runRenderApp({
    manifestPath,
    rootDir: f.root,
    dataDir: join(f.root, "data"),
    gatewayPort,
    appPortA,
    appPortB,
    env: process.env,
    ...runnerOptions,
  });
  void running.catch(() => {});
  let finished = false;
  void running
    .finally(() => {
      finished = true;
    })
    .catch(() => {});
  t.after(async () => {
    if (!finished) process.emit("SIGTERM", "SIGTERM");
    await running.catch(() => {});
  });
  const request = (path: string) =>
    fetch(`http://127.0.0.1:${gatewayPort}${path}`, {
      headers: { "x-qm-render-app-token": renderGatewayToken("a".repeat(43), Date.now() + 60_000) },
      signal: AbortSignal.timeout(5_000),
    });
  const deadline = Date.now() + 30_000;
  while (!finished && Date.now() < deadline) {
    const response = await request("/__qm_ready").catch(() => null);
    await response?.body?.cancel();
    if (response?.status === 204)
      return { request, running, gatewayPort, appPort: appPortA, appDir: join(f.root, "slots", "a", "app") };
    await delay(25);
  }
  if (finished) throw new Error(`Runner exited with ${await running}`);
  throw new Error("Runner did not become ready");
}

test(
  "Render runner boots an immutable Git version after core and app cache deletion",
  { timeout: 150_000 },
  async (t) => {
    const f = await fixture(t);
    const v1 = f.d.versions[0]!;
    const manifest = {
      ...(await f.artifacts.prepare(f.d, v1)),
      gatewayToken: "a".repeat(43),
      readinessNonce: "n".repeat(43),
    };
    const manifestPath = join(f.root, "artifact.json");
    const appDir = join(f.root, "slots", "a", "app");
    const dataDir = join(f.root, "data");
    const gatewayPort = await freePort();
    const appPortA = await freePort();
    const appPortB = await freePort();
    await writeFile(manifestPath, JSON.stringify(manifest));
    await chmod(manifestPath, 0o600);
    await f.deployStore.addVersion(f.d.id, {
      snapshotDir: "/unused",
      entrypoint: "node app.cjs",
      files: [{ path: "app.cjs", data: "process.exit(24);" }],
    });
    await rm(f.gitDir, { recursive: true, force: true });
    await runUntilReadyThenExit({
      manifestPath,
      rootDir: f.root,
      dataDir,
      gatewayPort,
      appPortA,
      appPortB,
      env: {
        ...process.env,
        APP_SECRET: "app-secret",
        GIT_CONFIG_VALUE_0: "parent-token",
        QM_QA_GATEWAY_PORT: String(gatewayPort),
      },
    });
    assert.deepEqual(JSON.parse(await readFile(join(appDir, "result.json"), "utf8")), {
      version: 1,
      port: String(appPortA),
      secret: "app-secret",
      dataDir,
      gatewayPortBlocked: true,
    });
    await rm(join(f.root, "slots"), { recursive: true });
    await rm(join(f.root, "reader"), { recursive: true });
    await runUntilReadyThenExit({
      manifestPath,
      rootDir: f.root,
      dataDir,
      gatewayPort,
      appPortA,
      appPortB,
      env: { ...process.env, QM_QA_GATEWAY_PORT: String(gatewayPort) },
    });
    assert.equal(await readFile(join(appDir, "old.txt"), "utf8"), "old version");
    const restarted = createRenderDeployArtifacts({
      baseUrl: f.base,
      signingSecret,
      store: f.credentials,
      deployStore: f.deployStore,
    });
    assert.equal((await restarted.prepare(f.d, v1)).token, manifest.token);
  },
);

test("Render runner credentials deny forgery, cross-app fetches, and Git writes", async (t) => {
  const f = await fixture(t);
  const manifest = await f.artifacts.prepare(f.d, f.d.versions[0]!);
  const request = (url: string, token: string, method = "GET") =>
    fetch(url, { method, headers: { authorization: `Bearer ${token}` } });
  const refs = `${manifest.url}/info/refs?service=git-upload-pack`;
  assert.equal((await request(refs, manifest.token)).status, 200);
  assert.equal((await request(refs, `${manifest.token}forged`)).status, 401);
  assert.equal((await request(refs.replace(f.d.id, "other-app"), manifest.token)).status, 403);
  assert.equal((await request(`${manifest.url}/git-receive-pack`, manifest.token, "POST")).status, 403);
  const access = await verifyDeployGitAccess(signingSecret, manifest.token, Date.now() + 10 * 365 * 24 * 60 * 60_000);
  assert.equal(access?.permission, "read");
  assert.equal(await f.app.authorizesAppGitAccess(f.d.id, access!.principalId!, "write"), false);
  assert.equal(await f.app.authorizesAppGitAccess(f.d.id, "render-deploy:forged", "read"), false);
});

test("Archiving revokes a runner credential and restoration creates a new one", async (t) => {
  const f = await fixture(t);
  const version = f.d.versions[0]!;
  const manifest = await f.artifacts.prepare(f.d, version);
  await f.deploy.archiveApp(f.d.id);
  assert.equal((await f.deployStore.get(f.d.id))!.status, "archived");
  const url = `${manifest.url}/info/refs?service=git-upload-pack`;
  assert.equal((await fetch(url, { headers: { authorization: `Bearer ${manifest.token}` } })).status, 403);
  const next = await f.artifacts.prepare((await f.deployStore.get(f.d.id))!, version);
  assert.notEqual(next.token, manifest.token);
  assert.equal((await fetch(url, { headers: { authorization: `Bearer ${next.token}` } })).status, 200);
  assert.equal((await fetch(url, { headers: { authorization: `Bearer ${manifest.token}` } })).status, 403);
});

test("Render artifact preparation requires the exact stored version and secure core URL", async (t) => {
  const f = await fixture(t);
  const version = f.d.versions[0]!;
  await assert.rejects(f.artifacts.prepare(f.d, { ...version, commit: "f".repeat(40) }), /matching durable Git commit/);
  await assert.rejects(f.artifacts.prepare(f.d, { ...version, entrypoint: "other" }), /matching durable Git commit/);
  assert.equal(await f.credentials.get(f.d.id), null);
  const insecure = createRenderDeployArtifacts({
    baseUrl: "http://core.example",
    signingSecret,
    store: f.credentials,
    deployStore: f.deployStore,
  });
  await assert.rejects(insecure.prepare(f.d, version), /HTTPS PUBLIC_API_URL/);
});

test("Render runner rejects missing commits and revoked access without executing stale code", async (t) => {
  const f = await fixture(t);
  const manifest = await f.artifacts.prepare(f.d, f.d.versions[0]!);
  const file = join(f.root, "manifest.json");
  const dir = join(f.root, "app");
  await writeFile(file, JSON.stringify({ ...manifest, commit: "f".repeat(40) }));
  await assert.rejects(prepareRenderApp(file, dir), /Git command failed \(\d+\): \S/);
  await f.artifacts.revoke(f.d.id);
  await writeFile(file, JSON.stringify(manifest));
  await assert.rejects(prepareRenderApp(file, dir), /Git command failed \(\d+\): \S/);
});

test(
  "Render runner launches as a standalone process, swaps revisions without downtime, and preserves live version on failed reload",
  { timeout: 45_000 },
  async (t) => {
    const f = await fixture(
      t,
      `console.log("boot-v1");
require("node:http").createServer((_req, res) => res.end("v1:" + process.env.PORT + ":" + process.env.DATA_DIR))
.listen(Number(process.env.PORT), "127.0.0.1");`,
    );
    const v2 = await f.deployStore.addVersion(f.d.id, {
      snapshotDir: "/unused",
      entrypoint: "node app.cjs",
      files: [
        {
          path: "app.cjs",
          data: `console.log("boot-v2");
require("node:http").createServer((_req, res) => res.end("v2:" + process.env.PORT + ":" + process.env.DATA_DIR))
.listen(Number(process.env.PORT), "127.0.0.1");`,
        },
      ],
    });
    const v3Bad = await f.deployStore.addVersion(f.d.id, {
      snapshotDir: "/unused",
      entrypoint: "node app.cjs",
      files: [{ path: "app.cjs", data: 'console.error("broken-v3-output"); process.exit(1);' }],
    });
    const v4Bad = await f.deployStore.addVersion(f.d.id, {
      snapshotDir: "/unused",
      entrypoint: "node app.cjs",
      files: [
        {
          path: "app.cjs",
          data: 'require("node:http").createServer((req, res) => res.writeHead(500).end()).listen(+process.env.PORT, "127.0.0.1");',
        },
      ],
    });
    const slotRoot = join(f.root, "runner-root");
    const dataDir = join(f.root, "data");
    await cp(new URL("../src/deploy/render-runner", import.meta.url).pathname, slotRoot, { recursive: true });
    await chmod(slotRoot, 0o711);
    const linkedRoot = join(f.root, "runner-link");
    await symlink(slotRoot, linkedRoot);
    const runnerScript = join(linkedRoot, "start.mjs");
    const [gatewayPort, appPortA, appPortB] = await Promise.all([freePort(), freePort(), freePort()]);
    const token = "a".repeat(43);
    const appLatest = (await f.deployStore.get(f.d.id))!;
    const m1 = join(slotRoot, "app.json");
    const m2 = join(slotRoot, "v2.json");
    const m3 = join(slotRoot, "v3.json");
    await writeFile(
      m1,
      JSON.stringify({
        ...(await f.artifacts.prepare(appLatest, appLatest.versions[0]!)),
        readinessNonce: "1".repeat(43),
        gatewayToken: token,
      }),
      { mode: 0o600 },
    );
    await writeFile(
      m2,
      JSON.stringify({
        ...(await f.artifacts.prepare(appLatest, v2)),
        readinessNonce: "2".repeat(43),
        gatewayToken: token,
      }),
      { mode: 0o600 },
    );
    await writeFile(
      m3,
      JSON.stringify({
        ...(await f.artifacts.prepare(appLatest, v3Bad)),
        readinessNonce: "3".repeat(43),
        gatewayToken: token,
      }),
      { mode: 0o600 },
    );
    const runCmd = (args: string[]) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveCmd) => {
        const proc = spawn(process.execPath, [runnerScript, ...args], {
          env: process.env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        proc.stdout.on("data", (chunk) => (stdout += chunk));
        proc.stderr.on("data", (chunk) => (stderr += chunk));
        proc.on("exit", (code) => resolveCmd({ code, stdout, stderr }));
      });
    const serverProc = spawn(
      process.execPath,
      [runnerScript, "serve", m1, linkedRoot, String(gatewayPort), String(appPortA), String(appPortB), dataDir],
      { env: process.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let serverErr = "";
    serverProc.stderr.on("data", (chunk) => (serverErr += chunk));
    t.after(async () => {
      if (serverProc.exitCode === null && serverProc.signalCode === null) {
        serverProc.kill("SIGTERM");
        await once(serverProc, "exit").catch(() => {});
      }
    });
    const headers = { "x-qm-render-app-token": renderGatewayToken(token, Date.now() + 60_000) };
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (serverProc.exitCode !== null) throw new Error(`Runner exited (${serverProc.exitCode}): ${serverErr}`);
      const res = await fetch(`http://127.0.0.1:${gatewayPort}/__qm_ready`, { headers }).catch(() => null);
      if (res?.status === 204) break;
      await delay(50);
    }
    assert.equal(
      await (await fetch(`http://127.0.0.1:${gatewayPort}/`, { headers })).text(),
      `v1:${appPortA}:${dataDir}`,
    );
    assert.match(await readFile(join(slotRoot, "current.log"), "utf8"), /boot-v1/);
    const reloaded = await runCmd(["reload", m2, linkedRoot]);
    assert.equal(reloaded.code, 0, reloaded.stderr || reloaded.stdout);
    const readyV2 = await fetch(`http://127.0.0.1:${gatewayPort}/__qm_ready`, { headers });
    assert.equal(readyV2.status, 204);
    assert.equal(readyV2.headers.get("x-qm-render-app-ready"), "2".repeat(43));
    assert.equal(
      await (await fetch(`http://127.0.0.1:${gatewayPort}/`, { headers })).text(),
      `v2:${appPortB}:${dataDir}`,
    );
    assert.match(await readFile(join(slotRoot, "current.log"), "utf8"), /boot-v2/);
    const failed = await runCmd(["reload", m3, linkedRoot]);
    assert.equal(failed.code, 1);
    const failureBody = JSON.parse(failed.stdout) as { error: string; logExcerpt: string };
    assert.match(failureBody.error, /exited before it was ready/);
    assert.match(failureBody.logExcerpt, /broken-v3-output/);
    await writeFile(
      m3,
      JSON.stringify({
        ...(await f.artifacts.prepare(appLatest, v4Bad)),
        readinessNonce: "4".repeat(43),
        gatewayToken: token,
        startupTimeoutMs: 5000,
      }),
    );
    const reloadState = async () =>
      (
        await promisify(execFile)("curl", [
          "-sS",
          "--unix-socket",
          join(linkedRoot, "control.sock"),
          "http://localhost/reload",
        ])
      ).stdout;
    assert.equal(await reloadState(), "2".repeat(43));
    const unhealthyRun = runCmd(["reload", m3, linkedRoot]);
    for (const until = Date.now() + 4000; (await reloadState()) !== "reloading"; await delay(200))
      assert.ok(Date.now() < until);
    const unhealthy = await unhealthyRun;
    assert.equal(await reloadState(), "2".repeat(43));
    assert.equal(unhealthy.code, 1);
    assert.match(unhealthy.stdout, /HTTP 500/);
    assert.equal(
      await (await fetch(`http://127.0.0.1:${gatewayPort}/`, { headers })).text(),
      `v2:${appPortB}:${dataDir}`,
    );
    serverProc.kill("SIGTERM");
    await once(serverProc, "exit");
    const unavailable = await runCmd(["reload", m2, linkedRoot]);
    assert.equal(unavailable.code, 75);
  },
);

test("Render runner preserves relative Git symlinks after source staging cleanup", async (t) => {
  const f = await fixture(t);
  const exec = promisify(execFile);
  const checkout = join(f.root, "symlink-source");
  const repo = await f.deployStore.repoUrl(f.d.id);
  await exec("git", ["clone", "--quiet", repo, checkout]);
  await exec("git", ["checkout", "--quiet", "--detach", f.d.versions[0]!.commit!], { cwd: checkout });
  await symlink("old.txt", join(checkout, "linked.txt"));
  await exec("git", ["add", "linked.txt"], { cwd: checkout });
  await exec(
    "git",
    [
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--quiet",
      "-m",
      "Add relative link",
    ],
    { cwd: checkout },
  );
  const { stdout } = await exec("git", ["rev-parse", "HEAD"], { cwd: checkout });
  await exec("git", ["push", "--quiet", "origin", "HEAD:refs/heads/current"], { cwd: checkout });
  const version = await f.deployStore.addVersionFromCommit(f.d.id, stdout.trim());
  assert.ok(version);
  const manifest = await f.artifacts.prepare(f.d, version);
  const file = join(f.root, "symlink-manifest.json");
  const dir = join(f.root, "app");
  await writeFile(file, JSON.stringify(manifest));
  await prepareRenderApp(file, dir);
  assert.equal(await readlink(join(dir, "linked.txt")), "old.txt");
  assert.equal(await readFile(join(dir, "old.txt"), "utf8"), "old version");
  assert.equal(await readFile(join(dir, "linked.txt"), "utf8"), "old version");
});

test("Render private gateway rejects peer requests and removes its credential before forwarding", async (t) => {
  let tokenHeader: unknown;
  let ready = true;
  const application = createHttpServer((req, res) => {
    tokenHeader = req.headers["x-qm-render-app-token"];
    res.end("application");
  });
  await new Promise<void>((resolve) => application.listen(0, "127.0.0.1", resolve));
  const gateway = createRenderAppGateway(() => ({
    token: "a".repeat(43),
    readinessNonce: "n".repeat(43),
    isReady: () => ready,
    appPort: (application.address() as AddressInfo).port,
  }));
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    gateway.closeAllConnections();
    application.closeAllConnections();
    await Promise.all([
      new Promise<void>((resolve) => gateway.close(resolve)),
      new Promise<void>((resolve) => application.close(() => resolve())),
    ]);
  });
  const url = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
  const valid = renderGatewayToken("a".repeat(43), Date.now() + 60_000);
  const rejected = [
    "other-app",
    "a".repeat(43),
    renderGatewayToken("a".repeat(43), Date.now() - 1),
    renderGatewayToken("b".repeat(43), Date.now() + 60_000),
    `${Date.now() + 60_000}.${valid.split(".")[1]!.slice(1)}`,
  ];
  assert.equal((await fetch(url)).status, 403);
  for (const token of rejected)
    assert.equal((await fetch(url, { headers: { "x-qm-render-app-token": token } })).status, 403);
  const response = await fetch(url, { headers: { "x-qm-render-app-token": valid } });
  assert.equal(await response.text(), "application");
  assert.equal(tokenHeader, undefined);
  for (const token of [undefined, ...rejected, valid]) {
    const response = await fetch(`${url}/__qm_ready`, {
      headers: token ? { "x-qm-render-app-token": token } : {},
    });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("x-qm-render-app-ready"), token === valid ? "n".repeat(43) : null);
  }
  ready = false;
  const unavailable = await fetch(`${url}/__qm_ready`, { headers: { "x-qm-render-app-token": valid } });
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("cache-control"), "no-store");
  assert.equal(unavailable.headers.get("x-qm-render-app-ready"), null);
});

test(
  "Render runner checks HTTP once at launch and tracks the listener without ongoing requests",
  { timeout: 45_000 },
  async (t) => {
    const app = await startApp(
      t,
      `const seen = [];
const server = require("node:http").createServer((req, res) => {
  seen.push(req.url);
  if (req.url === "/seen") return res.end(JSON.stringify(seen));
  if (req.url === "/hang") return;
  if (req.url === "/refuse") {
    res.setHeader("Connection", "close");
    server.close();
    setTimeout(() => server.listen(Number(process.env.PORT), "127.0.0.1"), 1_500);
  }
  res.end("ready");
});
server.listen(Number(process.env.PORT), "127.0.0.1");`,
      undefined,
      { readinessSweepMs: 100 },
    );
    await delay(500);
    assert.deepEqual(JSON.parse(await (await app.request("/seen")).text()), ["/", "/seen"]);
    const hanging = app.request("/hang").catch(() => null);
    await delay(500);
    const hung = await app.request("/__qm_ready");
    assert.equal(hung.status, 204);
    assert.equal(hung.headers.get("x-qm-render-app-ready"), "n".repeat(43));
    await (await app.request("/refuse")).text();
    assert.equal((await app.request("/")).status, 502);
    await delay(600);
    const refused = await app.request("/__qm_ready");
    assert.equal(refused.status, 503);
    assert.equal(refused.headers.get("x-qm-render-app-ready"), null);
    assert.equal((await app.request("/")).status, 503);
    await delay(1_600);
    assert.equal(await (await app.request("/")).text(), "ready");
    const recovered = await app.request("/__qm_ready");
    assert.equal(recovered.status, 204);
    assert.equal(recovered.headers.get("x-qm-render-app-ready"), "n".repeat(43));
    assert.deepEqual(JSON.parse(await (await app.request("/seen")).text()), [
      "/",
      "/seen",
      "/hang",
      "/refuse",
      "/",
      "/seen",
    ]);
    await hanging;
  },
);

test("Render runner drains responses after the entrypoint shell exits on shutdown", { timeout: 45_000 }, async (t) => {
  const app = await startApp(
    t,
    `const server = require("node:http").createServer((req, res) => {
  if (req.url === "/slow") {
    res.writeHead(200);
    res.flushHeaders();
    setTimeout(() => res.end("complete response"), 500);
  } else res.end("ready");
});
server.listen(Number(process.env.PORT), "127.0.0.1");
process.on("SIGTERM", () => server.close(() => process.exit(0)));`,
    "node app.cjs && true",
  );
  const response = await app.request("/slow");
  process.emit("SIGTERM", "SIGTERM");
  assert.equal(await response.text(), "complete response");
  assert.equal(await app.running, 0);
});

test("Render runner waits for descendant cleanup without active requests", { timeout: 45_000 }, async (t) => {
  const app = await startApp(
    t,
    `const server = require("node:http").createServer((_req, res) => res.end("ready"));
server.listen(Number(process.env.PORT), "127.0.0.1");
process.on("SIGTERM", () => {
  server.close();
  setTimeout(() => {
    require("node:fs").writeFileSync("cleanup.txt", "complete");
    process.exit(0);
  }, 250);
});`,
    "node app.cjs && true",
  );
  process.emit("SIGTERM", "SIGTERM");
  assert.equal(await app.running, 0);
  assert.equal(await readFile(join(app.appDir, "cleanup.txt"), "utf8"), "complete");
});

test("Render runner drains finite responses to a slow reader across retirement", { timeout: 45_000 }, async (t) => {
  const payloadSize = 256 * 1024;
  const app = await startApp(
    t,
    `const body = "z".repeat(${payloadSize});
const server = require("node:http").createServer((req, res) => {
  if (req.url === "/finite") {
    res.writeHead(200, { "content-length": String(body.length) });
    res.end(body);
  } else res.end("ready");
});
server.listen(Number(process.env.PORT), "127.0.0.1");`,
  );
  const socket = connect(app.gatewayPort, "127.0.0.1");
  t.after(() => socket.destroy());
  socket.pause();
  await once(socket, "connect");
  socket.write(
    `GET /finite HTTP/1.1\r\nHost: localhost\r\nx-qm-render-app-token: ${renderGatewayToken("a".repeat(43), Date.now() + 60_000)}\r\n\r\n`,
  );
  await delay(100);
  process.emit("SIGTERM", "SIGTERM");
  await delay(250);
  const chunks: Buffer[] = [];
  for (;;) {
    const chunk = socket.read() as Buffer | null;
    if (chunk) {
      chunks.push(chunk);
      await delay(10);
      continue;
    }
    if (socket.readableEnded) break;
    await Promise.race([once(socket, "readable"), once(socket, "end")]);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  const body = raw.slice(raw.indexOf("\r\n\r\n") + 4);
  assert.equal(body.length, payloadSize);
  assert.equal(await app.running, 0);
});

test(
  "Render runner kills an app that ignores SIGTERM once the shutdown grace period ends",
  { timeout: 45_000 },
  async (t) => {
    const app = await startApp(
      t,
      `const server = require("node:http").createServer((_req, res) => res.end("ready"));
server.listen(Number(process.env.PORT), "127.0.0.1");
process.on("SIGTERM", () => {});`,
      undefined,
      { shutdownGraceMs: 500 },
    );
    const stopped = Date.now();
    process.emit("SIGTERM", "SIGTERM");
    assert.equal(await app.running, 0);
    assert.ok(Date.now() - stopped < 10_000);
  },
);

test(
  "Render runner starts the app outside group 1000 so a Render secret file stays unreadable",
  { skip: process.getuid?.() === 0 ? false : "switching the app user requires root", timeout: 45_000 },
  async (t) => {
    const app = await startApp(
      t,
      `const fs = require("node:fs");
const server = require("node:http").createServer((req, res) => {
  if (req.url === "/identity") return res.end([process.getuid(), process.getgid(), ...process.getgroups()].join(":"));
  if (req.url === "/manifest") {
    try {
      fs.readFileSync(process.env.QM_TEST_MANIFEST);
      return res.end("readable");
    } catch (error) {
      return res.end(error.code);
    }
  }
  res.end("ready");
});
server.listen(Number(process.env.PORT), "127.0.0.1");`,
      undefined,
      {
        beforeStart: async (manifestPath) => {
          await chown(manifestPath, 0, 1000);
          await chmod(manifestPath, 0o640);
        },
      },
    );
    assert.equal(await (await app.request("/identity")).text(), "10001:10001:10001");
    assert.equal(await (await app.request("/manifest")).text(), "EACCES");
  },
);

test(
  "Render runner refuses to start an app beside a manifest the app user could read",
  { skip: process.getuid?.() === 0 ? false : "switching the app user requires root", timeout: 45_000 },
  async (t) => {
    for (const [mode, uid, gid] of [
      [0o644, 0, 0],
      [0o600, 10001, 0],
      [0o640, 0, 10001],
    ] as const) {
      await assert.rejects(
        startApp(
          t,
          'require("node:http").createServer((_req, res) => res.end("ready")).listen(process.env.PORT);',
          undefined,
          {
            beforeStart: async (manifestPath) => {
              await chown(manifestPath, uid, gid);
              await chmod(manifestPath, mode);
            },
          },
        ),
        /refuses a manifest the app user can read/,
      );
    }
  },
);

async function upgrade(t: TestContext, port: number, token?: string, head = "", until?: string) {
  const socket = connect(port, "127.0.0.1");
  t.after(() => {
    socket.destroy();
  });
  return await new Promise<string>((resolve, reject) => {
    let data = "";
    socket.setTimeout(5_000, () => {
      socket.destroy();
      reject(new Error(`Upgrade timed out: ${data}`));
    });
    socket.on("error", reject);
    socket.on("end", () => resolve(data));
    socket.on("data", (chunk) => {
      data += chunk.toString();
      if (until && data.includes(until)) {
        socket.destroy();
        resolve(data);
      }
    });
    socket.on("connect", () =>
      socket.write(
        `GET /socket HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${token ? `x-qm-render-app-token: ${token}\r\n` : ""}\r\n${head}`,
      ),
    );
  });
}

test("Render gateway forwards WebSocket upgrades, both head buffers, and HTTP rejections", async (t) => {
  let reject = false;
  let forwardedToken: unknown;
  const application = createHttpServer();
  application.on("upgrade", (req, socket, head) => {
    t.after(() => {
      socket.destroy();
    });
    forwardedToken = req.headers["x-qm-render-app-token"];
    socket.on("error", () => {});
    socket.on("end", () => socket.end());
    if (reject) {
      socket.end(
        "HTTP/1.1 401 Unauthorized\r\nContent-Length: 6\r\nWWW-Authenticate: Bearer\r\nConnection: close\r\n\r\ndenied",
      );
      return;
    }
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nserver-head");
    if (head.length) socket.write(`echo:${head}`);
    socket.on("data", (chunk) => socket.write(`echo:${chunk}`));
  });
  await new Promise<void>((resolve) => application.listen(0, "127.0.0.1", resolve));
  let ready = true;
  const appPort = (application.address() as AddressInfo).port;
  const gateway = createRenderAppGateway(() => ({
    token: "a".repeat(43),
    readinessNonce: "",
    appPort,
    isReady: () => ready,
  }));
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    gateway.close();
    application.close();
  });
  const gatewayPort = (gateway.address() as AddressInfo).port;
  const valid = renderGatewayToken("a".repeat(43), Date.now() + 60_000);
  assert.match(await upgrade(t, gatewayPort), /^HTTP\/1.1 403 /);
  assert.match(await upgrade(t, gatewayPort, "a".repeat(43)), /^HTTP\/1.1 403 /);
  ready = false;
  assert.match(await upgrade(t, gatewayPort, valid), /^HTTP\/1.1 503 /);
  ready = true;
  const switched = await upgrade(t, gatewayPort, valid, "client-head", "echo:client-head");
  assert.match(switched, /^HTTP\/1.1 101 /);
  assert.ok(switched.includes("server-head"));
  assert.equal(forwardedToken, undefined);
  reject = true;
  const denied = await upgrade(t, gatewayPort, valid);
  assert.match(denied, /^HTTP\/1.1 401 /);
  assert.match(denied, /www-authenticate: Bearer/i);
  assert.ok(denied.endsWith("denied"));
  await new Promise<void>((resolve) => application.close(() => resolve()));
  assert.match(await upgrade(t, gatewayPort, valid), /^HTTP\/1.1 502 /);
});

test("Render gateway keeps proxying after clients disconnect mid-request", { timeout: 15_000 }, async (t) => {
  for (const kind of ["request body", "response", "WebSocket"] as const) {
    await t.test(kind, async (t) => {
      const started = Promise.withResolvers<void>();
      const closed = Promise.withResolvers<void>();
      const application = createHttpServer((req, res) => {
        if (req.url === "/abort") {
          req.socket.on("close", () => closed.resolve());
          started.resolve();
        } else res.end("ready");
      });
      application.on("upgrade", (_req, socket) => {
        t.after(() => {
          socket.destroy();
        });
        socket.on("error", () => socket.destroy());
        socket.on("end", () => socket.destroy());
        socket.on("close", () => closed.resolve());
        started.resolve();
      });
      await new Promise<void>((resolve) => application.listen(0, "127.0.0.1", resolve));
      const gateway = createRenderAppGateway(() => ({
        token: "a".repeat(43),
        readinessNonce: "",
        appPort: (application.address() as AddressInfo).port,
        isReady: () => true,
      }));
      await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
      t.after(() => {
        gateway.closeAllConnections();
        gateway.close();
        application.closeAllConnections();
        application.close();
      });
      const gatewayPort = (gateway.address() as AddressInfo).port;
      const client = connect(gatewayPort, "127.0.0.1");
      t.after(() => {
        client.destroy();
      });
      client.on("connect", () => {
        const body = kind === "request body";
        const headers = {
          "request body": "Content-Length: 10\r\n",
          response: "",
          WebSocket: "Connection: Upgrade\r\nUpgrade: websocket\r\n",
        }[kind];
        client.write(
          `${body ? "POST" : "GET"} /abort HTTP/1.1\r\nHost: localhost\r\nx-qm-render-app-token: ${renderGatewayToken("a".repeat(43), Date.now() + 60_000)}\r\n${headers}\r\n${body ? "x" : ""}`,
        );
      });
      await started.promise;
      client.destroy();
      await closed.promise;
      const response = await fetch(`http://127.0.0.1:${gatewayPort}/`, {
        headers: { "x-qm-render-app-token": renderGatewayToken("a".repeat(43), Date.now() + 60_000) },
      });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "ready");
    });
  }
});

test("Render gateway flushes WebSocket close frames to a slow client", { timeout: 5_000 }, async (t) => {
  const closeFrame = Buffer.from([0x88, 0x02, 0x03, 0xe8]);
  const application = createHttpServer();
  application.on("upgrade", (_req, socket) => {
    t.after(() => {
      socket.destroy();
    });
    socket.on("error", () => {});
    socket.end(
      Buffer.concat([
        Buffer.from("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"),
        closeFrame,
      ]),
    );
  });
  await new Promise<void>((resolve) => application.listen(0, "127.0.0.1", resolve));
  const gateway = createRenderAppGateway(() => ({
    token: "a".repeat(43),
    readinessNonce: "",
    appPort: (application.address() as AddressInfo).port,
    isReady: () => true,
  }));
  t.after(() => {
    gateway.close();
    application.close();
  });
  const received: Buffer[] = [];
  const client = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      setTimeout(() => {
        if (!client.destroyed) received.push(Buffer.from(chunk));
        done();
      }, 50);
    },
  });
  t.after(() => {
    client.destroy();
  });
  const finished = new Promise<void>((resolve) => {
    client.once("finish", resolve);
    client.once("close", resolve);
  });
  gateway.emit(
    "upgrade",
    {
      headers: {
        "x-qm-render-app-token": renderGatewayToken("a".repeat(43), Date.now() + 60_000),
        connection: "Upgrade",
        upgrade: "websocket",
      },
      method: "GET",
      url: "/socket",
    },
    client,
    Buffer.alloc(0),
  );
  await finished;
  const response = Buffer.concat(received);
  assert.match(response.toString(), /^HTTP\/1.1 101 /);
  assert.deepEqual(response.subarray(-closeFrame.length), closeFrame);
});

test("chownTree skips symlinks and FIFOs without hanging or traversing outside dataDir", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "qm-chown-data-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outside = join(root, "outside");
  const dataDir = join(root, "data");
  await mkdir(outside, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const secret = join(outside, "secret.json");
  await writeFile(secret, "secret", { mode: 0o600 });
  await symlink(outside, join(dataDir, "escape"));
  await promisify(execFile)("mkfifo", [join(dataDir, "pipe")]);
  await writeFile(join(dataDir, "ok.db"), "db", { mode: 0o644 });
  await chownTree(dataDir, process.getuid?.() ?? 10001, process.getgid?.() ?? 10001);
  const { stat: fsStat } = await import("node:fs/promises");
  assert.equal((await fsStat(secret)).mode & 0o777, 0o600);
});
