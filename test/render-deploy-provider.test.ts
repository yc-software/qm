import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import pg from "pg";
import { migrateLegacyRenderApps } from "../scripts/render-migrate-apps.ts";
import type { AppVersion } from "../src/deploy/deploy-store.ts";
import { createRenderDeployProvider, type StoredRenderDeploy } from "../src/deploy/render-deploy-provider.ts";
import { createSdkRenderClient, type RenderClient } from "../src/sandbox/render-client.ts";
import { parseTar } from "../src/sandbox/tar.ts";
import { createFakeRender, fakeApp, serveFakeRenderApi } from "./support/fake-render.ts";
import { createPostgresMap } from "../src/persistence/durable-map.ts";
import { testDatabaseUrl, testPgPool } from "./support/test-database.ts";

test("Render deploys published apps in sandboxes with shared /data filesystems and retains live routes across failures", async (t) => {
  const fake = createFakeRender();
  t.after(() => fake.cleanup());
  let builderArchive: Uint8Array | undefined;
  let prepareRuns = 0;
  let launchFailure = false;
  let gatewayUnavailable = false;
  let denySharedFilesystems = false;
  let ingressWakes = true;
  let missProbe = false;
  let ingressDown = false;
  let loseReloadReply: false | "before" | "after" | "unconfirmed" = false;
  let interruptCreate: false | "afterOnCreated" | "beforeOnCreated" = "afterOnCreated";
  const startupLog = `first startup line\n${"x".repeat(4500)}\nfailed candidate: source-token\n`;
  let onStart = async () => {};
  const live = new Map<string, { id: string; nonce: string; commit: string; runtimeEnv: Record<string, string> }>();
  const staged = new Map<string, { id: string; nonce: string; commit: string; runtimeEnv: Record<string, string> }>();
  const wakes: string[] = [];
  const reportedErrors: Array<{ code: string; message: string }> = [];
  const creations: Array<Record<string, unknown>> = [];
  serveFakeRenderApi(t, fake, async (request) => {
    if (request.method === "POST" && new URL(request.url).pathname === "/v1/sandboxes") {
      const payload = (await request.clone().json()) as Record<string, unknown>;
      creations.push(payload);
      if (denySharedFilesystems && payload.sharedFilesystems)
        return Response.json({ message: "shared filesystems forbidden" }, { status: 403 });
    }
    return undefined;
  });
  const sdk = createSdkRenderClient({ apiKey: "test", workspaceId: "team" });
  const client: RenderClient = {
    ...sdk,
    async create(options) {
      if (options.exposePorts && interruptCreate === "beforeOnCreated") {
        await sdk.create({ ...options, onCreated: undefined });
        throw new Error("creation interrupted before onCreated");
      }
      const sandbox = await sdk.create(options);
      if (options.exposePorts && interruptCreate === "afterOnCreated")
        throw new Error("creation interrupted after allocation");
      return sandbox;
    },
    async importImage(source, name) {
      fake.publishImage(source, source.slice(source.lastIndexOf("@") + 1));
      return sdk.importImage(source, name);
    },
    async writeTarBytes(id, dir, archive, signal) {
      if (dir === "/data") {
        await fake.client.writeTarBytes(id, "/data", archive);
        return;
      }
      const entries = await parseTar(archive);
      const manifest = entries.find(({ path }) => path === "app.json" || path === "next.json");
      if (!manifest) {
        builderArchive = archive;
        return sdk.writeTarBytes(id, "/root/runner", archive, signal);
      }
      const { commit, readinessNonce, runtimeEnv } = JSON.parse(manifest.data.toString());
      assert.equal(runtimeEnv.APP_VALUE, "retained");
      staged.set(`${id}--80.example`, { id, nonce: readinessNonce, commit, runtimeEnv });
    },
    async execCommand(id, command, signal) {
      assert.ok(signal);
      if (command === "true") {
        wakes.push(id);
        fake.sandboxes.get(id)!.status = "running";
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (command.includes("prepare.sh")) {
        prepareRuns++;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      const host = `${id}--80.example`;
      if (command.includes("curl "))
        return loseReloadReply === "unconfirmed"
          ? { exitCode: 7, stdout: "", stderr: "" }
          : { exitCode: live.has(host) ? 0 : 7, stdout: live.get(host)?.nonce ?? "", stderr: "" };
      if (command.includes("start.mjs reload")) {
        await onStart();
        if (gatewayUnavailable) return { exitCode: 75, stdout: "", stderr: "connect ENOENT control.sock\n" };
        if (launchFailure)
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              error: "Render app exited before it was ready (1)",
              logExcerpt: startupLog.slice(-4000),
            }),
            stderr: "",
          };
        const candidate = staged.get(host);
        if (loseReloadReply === "before") throw new Error("exec stream reset");
        if (candidate) live.set(host, candidate);
        if (loseReloadReply) throw new Error("exec stream reset");
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (command.includes("start.mjs launch")) {
        await onStart();
        if (launchFailure) {
          await fake.client.writeFileBytes(id, "/root/slots/a.log", Buffer.from(startupLog));
          return { exitCode: 1, stdout: "", stderr: "launch failed" };
        }
        const candidate = staged.get(host);
        if (candidate) live.set(host, candidate);
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (command.includes("slots/a.log") || command.includes("current.log"))
        return fake.client.runScript(id, command.replaceAll("/opt/qm-preview/", "/root/"), 30);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  const pg = testPgPool();
  const store = createPostgresMap<StoredRenderDeploy>(pg, "render_deploy_bodies");
  let updatedHost: string | undefined;
  const platform = {
    appEnv: async () => ({ CONNECTION_TOKEN: "injected" }),
    setEndpoint: async (_id: string, endpoint: { host: string }) => {
      updatedHost = endpoint.host;
    },
  };
  const provider = createRenderDeployProvider({
    ...platform,
    apiKey: "test",
    workspaceId: "team",
    store,
    sandboxClient: client,
    deployTimeoutMs: 500,
    pollIntervalMs: 10,
    onError: (entry) => reportedErrors.push({ code: entry.code, message: entry.message }),
    artifacts: {
      prepare: async (app, v) => ({
        url: `https://core.example/${app.id}/git`,
        token: "source-token",
        commit: v.commit!,
        entrypoint: v.entrypoint,
      }),
      revoke: async () => {},
      authorizes: async () => false,
    },
    fetchImpl: async (input) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, "/__qm_ready");
      if (missProbe || ingressDown) {
        missProbe = false;
        return new Response(null, { status: 503 });
      }
      const entry = live.get(url.hostname);
      const box = entry ? fake.sandboxes.get(entry.id) : undefined;
      if (entry && box?.status === "suspended" && ingressWakes) box.status = "running";
      return entry && box?.status === "running"
        ? new Response(null, { status: 204, headers: { "x-qm-render-app-ready": entry.nonce } })
        : new Response(null, { status: 503 });
    },
  });
  assert.deepEqual(provider.profile, { managedScaleToZero: true, dataDir: "/data" });
  const v1: AppVersion = {
    version: 1,
    createdAt: 1,
    entrypoint: "node app.js",
    snapshotDir: "/unused",
    commit: "a".repeat(40),
    env: { APP_VALUE: "retained" },
  };
  const app = fakeApp([v1]);
  const legacy = { deploymentId: app.id, token: "legacy", suspended: false, serviceId: "srv-old" };
  await store.put(app.id, legacy);
  await assert.rejects(provider.apply(app, v1), /render-migrate-apps/);
  await assert.rejects(provider.destroy(app), /render-migrate-apps/);
  assert.deepEqual(await store.get(app.id), legacy);
  await store.delete(app.id);
  denySharedFilesystems = true;
  await assert.rejects(provider.apply(app, v1), /Sandboxes and Shared Filesystems read\/write permissions/);
  denySharedFilesystems = false;
  await assert.rejects(provider.apply(app, v1), /Render app failed to start/);
  assert.equal(prepareRuns, 1);
  assert.deepEqual(await fake.client.listLive(`qm-app-${app.id}`), []);
  interruptCreate = "beforeOnCreated";
  await assert.rejects(provider.apply(app, v1), /creation interrupted before onCreated/);
  assert.deepEqual(await fake.client.listLive(`qm-app-${app.id}`), []);
  assert.equal((await store.get(app.id))?.suspended, true);
  interruptCreate = false;
  launchFailure = true;
  let message = "";
  await assert.rejects(provider.apply(app, v1), (error: Error) => {
    message = error.message;
    return message.includes("failed candidate") && Boolean(error.cause);
  });
  assert.equal(prepareRuns, 1);
  assert.equal(reportedErrors.at(-1)?.code, "app_start_failed");
  assert.ok(builderArchive);
  const sandbox = await mkdtemp(join(tmpdir(), "render-package-free-app-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  execFileSync("tar", ["-xf", "-", "-C", sandbox], { input: builderArchive });
  const appDir = join(sandbox, "slots", "a", "app");
  await mkdir(appDir, { recursive: true });
  assert.equal(execFileSync("npm", ["prefix"], { cwd: appDir, encoding: "utf8" }).trim(), await realpath(appDir));
  const inactive = (await store.get(app.id))!;
  assert.equal(inactive.suspended, true);
  assert.equal(inactive.sandboxId, undefined);
  assert.deepEqual(await fake.client.listLive(`qm-app-${app.id}`), []);
  assert.match(message, /Redacted startup excerpt \(last 4000 bytes\)/);
  assert.doesNotMatch(message, /first startup line|source-token|sandbox expiry/);
  assert.equal(await provider.logs!(app, { tailLines: 10 }), null);
  launchFailure = false;
  const original = await provider.apply(app, v1);
  assert.equal(creations.find((entry) => entry.buildId)?.sharedFilesystems, undefined);
  assert.partialDeepStrictEqual(creations.at(-1), {
    timeoutSeconds: 0,
    idleTimeoutSeconds: 600,
    exposedPorts: [{ protocol: "tcp", port: 80 }],
    sharedFilesystems: [{ name: `qm-app-${app.id}`, mountPath: "/data" }],
  });
  const id = (await store.get(app.id))!.sandboxId!;
  ingressDown = true;
  await assert.rejects(provider.apply(app, v1), /HTTP 503/);
  assert.equal((await fake.client.get(id))?.status, "running");
  ingressDown = false;
  missProbe = true;
  assert.equal((await provider.apply(app, v1)).host, original.host);
  assert.equal((await store.get(app.id))!.sandboxId, id);
  await fake.client.writeFileBytes(id, "/data/persisted.txt", Buffer.from("shared-data"));
  await fake.client.writeFileBytes(id, "/root/current.log", Buffer.alloc(2 * 1024 * 1024, 120));
  const oversized = await provider.logs!(app, { tailLines: 1 });
  assert.match(oversized!, /^\[Earlier output omitted: MAX_LOG_BYTES=/);
  assert.ok(oversized!.length < 2 * 1024 * 1024);
  await fake.client.writeFileBytes(id, "/root/current.log", Buffer.from("v1 live output"));
  const v2 = { ...v1, version: 2, commit: "b".repeat(40), env: { APP_VALUE: "retained" } };
  app.versions.push(v2);
  app.currentVersion = 2;
  app.status = "running";
  onStart = async () => {
    assert.equal((await provider.resolveEndpoint!(app, v2))?.host, original.host);
    assert.equal((await store.get(app.id))!.liveVersion, 1);
  };
  launchFailure = true;
  await assert.rejects(provider.apply(app, v2), /failed candidate/);
  assert.equal(await provider.logs!(app, { tailLines: 10 }), "v1 live output");
  assert.equal((await provider.resolveEndpoint!(app, v2))?.host, original.host);
  assert.equal((await store.get(app.id))!.liveVersion, 1);
  launchFailure = false;
  const updated = await provider.apply(app, v2);
  assert.equal(updated.host, original.host);
  assert.equal((await store.get(app.id))!.sandboxId, id);
  assert.equal((await store.get(app.id))!.liveVersion, 2);
  fake.sandboxes.get(id)!.status = "suspended";
  assert.equal((await provider.resolveEndpoint!(app, v2))?.host, updated.host);
  assert.deepEqual(wakes, []);
  ingressWakes = false;
  fake.sandboxes.get(id)!.status = "suspended";
  assert.equal((await provider.resolveEndpoint!(app, v2))?.host, updated.host);
  assert.deepEqual(wakes, [id]);
  ingressWakes = true;
  onStart = async () => {};
  loseReloadReply = "after";
  assert.equal((await provider.apply(app, { ...v2, env: { ...v2.env, RELOAD: "1" } })).host, updated.host);
  assert.equal((await store.get(app.id))!.runtime!.nonce, live.get(updated.host)!.nonce);
  loseReloadReply = "before";
  const beforeLostRequest = await store.get(app.id);
  await assert.rejects(provider.apply(app, { ...v2, env: { ...v2.env, RELOAD: "2" } }), /exec stream reset/);
  assert.deepEqual(await store.get(app.id), beforeLostRequest);
  loseReloadReply = "unconfirmed";
  await provider.apply(app, { ...v2, env: { ...v2.env, RELOAD: "3" } });
  assert.equal((await fake.client.get(id))?.status, "terminated");
  loseReloadReply = false;
  const v3 = { ...v2, version: 3, commit: "c".repeat(40) };
  app.versions.push(v3);
  app.currentVersion = 3;
  gatewayUnavailable = true;
  const replacedAfterDeadGateway = await provider.apply(app, v3);
  gatewayUnavailable = false;
  const deadGatewayReplacementId = (await store.get(app.id))!.sandboxId!;
  assert.notEqual(deadGatewayReplacementId, id);
  assert.equal((await fake.client.get(id))?.status, "terminated");
  assert.equal((await provider.resolveEndpoint!(app, v3))?.host, replacedAfterDeadGateway.host);
  await store.merge(app.id, { runtime: { ...(await store.get(app.id))!.runtime!, digest: "older-runner" } });
  fake.failTerminate(new Error("sandbox retirement refused"), deadGatewayReplacementId);
  const sandboxesBeforeRefusedTerminate = fake.sandboxes.size;
  await assert.rejects(provider.apply(app, v3), /sandbox retirement refused/);
  assert.equal(fake.sandboxes.size, sandboxesBeforeRefusedTerminate);
  fake.failTerminate(undefined, deadGatewayReplacementId);
  launchFailure = true;
  await assert.rejects(provider.apply(app, v3), /failed candidate/);
  assert.equal((await fake.client.get(deadGatewayReplacementId))?.status, "terminated");
  assert.equal(fake.sandboxes.get(`sbx-${sandboxesBeforeRefusedTerminate + 1}`)?.status, "terminated");
  launchFailure = false;
  const replaced = await provider.apply(app, v3);
  const replacedRecord = (await store.get(app.id))!;
  assert.notEqual(replacedRecord.sandboxId, deadGatewayReplacementId);
  assert.equal((await provider.resolveEndpoint!(app, v3))?.host, replaced.host);
  assert.equal(
    Buffer.from((await fake.client.readFileBytes(replacedRecord.sandboxId!, "/data/persisted.txt"))!).toString("utf8"),
    "shared-data",
  );
  const activeEnv = { ...v2.env, CONNECTION_TOKEN: "injected" };
  await provider.apply(app, { ...v2, env: activeEnv });
  await provider.setAlwaysOn!(app, true);
  app.alwaysOn = true;
  assert.partialDeepStrictEqual(creations.at(-1), { timeoutSeconds: 0, idleTimeoutSeconds: 0 });
  const alwaysOn = (await store.get(app.id))!;
  assert.equal(alwaysOn.liveVersion, 2);
  assert.equal(updatedHost, alwaysOn.host);
  assert.partialDeepStrictEqual(live.get(alwaysOn.host!), { commit: v2.commit, runtimeEnv: activeEnv });
  assert.equal((await provider.apply(app, { ...v2, env: activeEnv })).host, alwaysOn.host);
  await provider.apply(app, { ...v3, env: activeEnv });
  assert.equal((await store.get(app.id))!.sandboxId, alwaysOn.sandboxId);
  await provider.setAlwaysOn!(app, false);
  assert.partialDeepStrictEqual(creations.at(-1), { timeoutSeconds: 0, idleTimeoutSeconds: 600 });
  const deadId = (await store.get(app.id))!.sandboxId!;
  live.delete((await store.get(app.id))!.host!);
  assert.equal(await provider.resolveEndpoint!(app, v3), null);
  assert.equal(await provider.resolveEndpoint!(app, v3), null);
  assert.equal((await fake.client.get(deadId))?.status, "running");
  const recovered = await provider.apply(app, v3);
  assert.notEqual((await store.get(app.id))!.sandboxId, deadId);
  assert.equal((await fake.client.get(deadId))?.status, "terminated");
  assert.equal((await provider.resolveEndpoint!(app, v3))?.host, recovered.host);
  await provider.destroy(app);
  await provider.apply(app, v3);
  const liveBeforeCrash = (await store.get(app.id))!;
  assert.ok(await provider.resolveEndpoint!(app, v3));
  ingressWakes = false;
  fake.sandboxes.get(liveBeforeCrash.sandboxId!)!.status = "suspended";
  assert.ok(await provider.resolveEndpoint!(app, v3));
  assert.equal((await fake.client.get(liveBeforeCrash.sandboxId!))?.status, "running");
  const staleRunnerSnapshot = await client.createSnapshot(
    liveBeforeCrash.sandboxId!,
    "qm-app-runner-0000000000000000",
    "runtime",
  );
  let oldLiveDuringRebuild: string | undefined;
  const rebuilding = createRenderDeployProvider({
    ...platform,
    apiKey: "test",
    workspaceId: "team",
    store,
    sandboxClient: {
      ...client,
      async execCommand(id, command, signal) {
        if (command.includes("prepare.sh"))
          oldLiveDuringRebuild = (await fake.client.get(liveBeforeCrash.sandboxId!))?.status;
        return client.execCommand(id, command, signal);
      },
    },
    artifacts: {
      prepare: async (_app, version) => ({
        url: "https://core.example/git",
        token: "source-token",
        commit: version.commit!,
        entrypoint: version.entrypoint,
        version: version.version,
      }),
      revoke: async () => {},
      authorizes: async () => false,
    },
    fetchImpl: async (input) => {
      const entry = live.get(new URL(String(input)).hostname);
      return entry
        ? new Response(null, { status: 204, headers: { "x-qm-render-app-ready": entry.nonce } })
        : new Response(null, { status: 503 });
    },
  });
  for (const snapshot of fake.snapshots.values()) {
    if (snapshot.id !== staleRunnerSnapshot.id && fake.snapshotSource(snapshot.id)?.name.startsWith("qm-app-runner-"))
      await fake.client.deleteSnapshot(snapshot);
  }
  await rebuilding.setAlwaysOn!(app, false);
  assert.equal(oldLiveDuringRebuild, "running");
  assert.equal(fake.snapshots.has(staleRunnerSnapshot.id), false);
  await provider.destroy(app);
});

test("render-migrate-apps migrates legacy Web Service SQLite data and deletes legacy resources", async (t) => {
  const fake = createFakeRender();
  t.after(() => fake.cleanup());
  serveFakeRenderApi(t, fake);
  const tmp = await mkdtemp(join(tmpdir(), "render-legacy-migrate-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const walSeed = join(tmp, "seed.db");
  const seedDb = new DatabaseSync(walSeed);
  seedDb.exec("PRAGMA journal_mode = WAL; CREATE TABLE notes (v TEXT); INSERT INTO notes VALUES ('migrated-row');");
  seedDb.close();
  const fakeLitestream = join(tmp, "litestream");
  await writeFile(fakeLitestream, `#!/bin/sh\nshift $(( $# - 1 ))\ncp ${JSON.stringify(walSeed)} "$1"\n`, {
    mode: 0o755,
  });
  await chmod(fakeLitestream, 0o755);
  const apiCalls: string[] = [];
  let suspended = false;
  const uploaded: Uint8Array[] = [];
  const sdk = createSdkRenderClient({ apiKey: "test", workspaceId: "tea-test" });
  const client: RenderClient = {
    ...sdk,
    async writeTarBytes(id, dir, archive, signal) {
      if (dir === "/data") {
        const entry = (await parseTar(archive)).find((item) => item.path === "app.db");
        if (entry) uploaded.push(entry.data);
        execFileSync("tar", ["-xf", "-", "-C", tmp], { input: archive });
        return;
      }
      return sdk.writeTarBytes(id, "/root/runner", archive, signal);
    },
    async execCommand(_id, command) {
      const stdout = execFileSync("sh", ["-c", command.replaceAll("/data/", "./")], { cwd: tmp, encoding: "utf8" });
      return { exitCode: 0, stdout, stderr: "" };
    },
  };
  const databaseUrl = testDatabaseUrl();
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const tenantId = (await pool.query<{ id: string }>("SELECT id FROM tenants LIMIT 1")).rows[0]!.id;
  const appId = `legacy-${randomUUID()}`;
  await pool.query("INSERT INTO render_deploy_bodies(tenant_id, id, json) VALUES ($1, $2, $3::jsonb)", [
    tenantId,
    appId,
    JSON.stringify({
      deploymentId: appId,
      serviceId: "srv-old",
      environmentId: "evm-old",
      host: "old.onrender.com",
      token: "t".repeat(43),
      liveVersion: 1,
      suspended: false,
    }),
  ]);
  t.after(async () => {
    await pool.query("DELETE FROM render_deploy_bodies WHERE tenant_id = $1 AND id = $2", [tenantId, appId]);
    await pool.end();
  });
  const logs: string[] = [];
  const common = {
    databaseUrl,
    apiKey: "test",
    workspaceId: "tea-test",
    appId,
    s3: { bucket: "qm-storage", endpoint: "https://minio.example", region: "us-east-1" },
    sandboxClient: client,
    litestreamBin: fakeLitestream,
    pollIntervalMs: 1,
    log: (line: string) => logs.push(line),
    fetchImpl: async (input: string | URL | Request, init?: RequestInit) => {
      const call = `${init?.method ?? "GET"} ${new URL(String(input)).pathname}`;
      apiCalls.push(call);
      if (call === "POST /v1/services/srv-old/suspend") {
        suspended = true;
        return new Response(null, { status: 202 });
      }
      if (call === "GET /v1/services/srv-old")
        return Response.json({ id: "srv-old", suspended: suspended ? "suspended" : "not_suspended" });
      return new Response(null, { status: 204 });
    },
  };
  assert.deepEqual(await migrateLegacyRenderApps({ ...common, apply: false }), {
    scanned: 1,
    migrated: 0,
    restoredDatabases: 0,
  });
  assert.ok(logs.some((line) => line.includes("restores only /data/app.db")));
  assert.deepEqual(apiCalls, []);
  await assert.rejects(
    migrateLegacyRenderApps({ ...common, s3: undefined, apply: true }),
    /Refusing --apply without S3_BUCKET/,
  );
  assert.deepEqual(apiCalls, []);
  const emptyLitestream = join(tmp, "litestream-empty");
  await writeFile(emptyLitestream, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await chmod(emptyLitestream, 0o755);
  await assert.rejects(
    migrateLegacyRenderApps({ ...common, litestreamBin: emptyLitestream, apply: true }),
    /No Litestream SQLite replica found/,
  );
  assert.deepEqual(apiCalls, ["POST /v1/services/srv-old/suspend", "GET /v1/services/srv-old"]);
  apiCalls.length = 0;
  const partial = join(tmp, "app.db");
  await writeFile(partial, "partial");
  await assert.rejects(migrateLegacyRenderApps({ ...common, apply: true }), /differs from the restored database/);
  assert.deepEqual(apiCalls, ["POST /v1/services/srv-old/suspend", "GET /v1/services/srv-old"]);
  await rm(partial);
  apiCalls.length = 0;
  suspended = false;
  assert.deepEqual(await migrateLegacyRenderApps({ ...common, apply: true }), {
    scanned: 1,
    migrated: 1,
    restoredDatabases: 1,
  });
  assert.equal(uploaded.length, 1);
  const outPath = join(tmp, "restored.db");
  await writeFile(outPath, uploaded[0]!);
  const restoredDb = new DatabaseSync(outPath);
  try {
    assert.equal((restoredDb.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode, "wal");
    assert.equal((restoredDb.prepare("SELECT v FROM notes").get() as { v: string }).v, "migrated-row");
  } finally {
    restoredDb.close();
  }
  assert.deepEqual(apiCalls, [
    "POST /v1/services/srv-old/suspend",
    "GET /v1/services/srv-old",
    "DELETE /v1/services/srv-old",
    "PATCH /v1/environments/evm-old",
    "DELETE /v1/environments/evm-old",
  ]);
  const after = (
    await pool.query<{ json: Record<string, unknown> }>(
      "SELECT json FROM render_deploy_bodies WHERE tenant_id = $1 AND id = $2",
      [tenantId, appId],
    )
  ).rows[0]!.json;
  assert.deepEqual(after, { deploymentId: appId, token: "t".repeat(43), suspended: false });
});

test("Render app runtime finishes importing its image asynchronously", async (t) => {
  const fake = createFakeRender();
  t.after(() => fake.cleanup());
  const source = "ghcr.io/example/runner:v1";
  fake.publishImage(source, `sha256:${"a".repeat(64)}`);
  fake.slowImports();
  serveFakeRenderApi(t, fake, (request) => {
    if (request.method === "GET" && new URL(request.url).pathname.includes("/builds/")) fake.slowImports(false);
    return undefined;
  });
  const client = createSdkRenderClient({ apiKey: "test", workspaceId: "tea-test" });
  const imported = await client.importImage(source, "qm-app-runner");
  const ready = await client.waitImage(imported);
  assert.equal(fake.images.get(ready.id)?.status, "succeeded");
});
