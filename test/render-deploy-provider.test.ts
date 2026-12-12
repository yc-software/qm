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
import { testDatabaseUrl, testMap } from "./support/test-database.ts";

test("Render deploys published apps in sandboxes with shared /data filesystems and retains live routes across failures", async (t) => {
  const fake = createFakeRender();
  t.after(() => fake.cleanup());
  let builderArchive: Uint8Array | undefined;
  let prepareRuns = 0;
  let launchFailure = false;
  let readinessFailure = false;
  let refuseRetirement = false;
  let denySharedFilesystems = false;
  const retiredSlots: string[] = [];
  let interruptCreate: false | "afterOnCreated" | "beforeOnCreated" = "afterOnCreated";
  const startupLog = `first startup line\n${"x".repeat(4500)}\nfailed candidate: source-token\n`;
  let onStart = async () => {};
  const slots = new Map<string, { id: string; nonce: string; commit: string; runtimeEnv: Record<string, string> }>();
  const wakes: string[] = [];
  const reportedErrors: Array<{ code: string; message: string }> = [];
  const creations: Array<Record<string, unknown>> = [];
  const http = serveFakeRenderApi(t, fake, async (request) => {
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
      const manifest = entries.find(({ path }) => path.endsWith("/app.json"));
      if (!manifest) {
        builderArchive = archive;
        return sdk.writeTarBytes(id, "/root/runner", archive, signal);
      }
      const { commit, readinessNonce, runtimeEnv } = JSON.parse(manifest.data.toString());
      assert.equal(runtimeEnv.APP_VALUE, "retained");
      const port = manifest.path.split(".")[0];
      slots.set(`${id}--${port}.example`, { id, nonce: readinessNonce, commit, runtimeEnv });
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
      if (command.includes("preview-slot.mjs retire")) {
        const port = command.split(" ").at(-1);
        if (refuseRetirement) return { exitCode: 1, stdout: "", stderr: "slot retirement refused" };
        retiredSlots.push(`${id}:${port}`);
      }
      const starting = command.includes("preview-slot.mjs start");
      if (starting) await onStart();
      const exitCode = launchFailure && starting ? 1 : 0;
      if (exitCode)
        await fake.client.writeFileBytes(id, `/root/${command.split(" ").at(-1)}.log`, Buffer.from(startupLog));
      if (command.startsWith("tail "))
        return fake.client.runScript(id, command.replace("/opt/qm-preview/", "/root/"), 30);
      return { exitCode, stdout: "", stderr: "" };
    },
  };
  assert.throws(
    () =>
      createRenderDeployProvider({
        apiKey: "test",
        workspaceId: "team",
        region: "virginia" as "oregon",
        store: testMap(),
        artifacts: { prepare: async () => assert.fail(), revoke: async () => {}, authorizes: async () => false },
      }),
    /Oregon region/,
  );
  const store = testMap<StoredRenderDeploy>();
  const provider = createRenderDeployProvider({
    apiKey: "test",
    workspaceId: "team",
    store,
    sandboxClient: client,
    deployTimeoutMs: 500,
    pollIntervalMs: 10,
    resolveCacheMs: 0,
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
      if (readinessFailure && url.hostname.endsWith("--81.example")) return new Response(null, { status: 503 });
      const slot = slots.get(url.hostname);
      return slot && fake.sandboxes.get(slot.id)?.status === "running"
        ? new Response(null, { status: 204, headers: { "x-qm-render-app-ready": slot.nonce } })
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
  denySharedFilesystems = true;
  await assert.rejects(provider.apply(app, v1), /Sandboxes and Shared Filesystems read\/write permissions/);
  denySharedFilesystems = false;
  await assert.rejects(provider.apply(app, v1), /Render app failed to start/);
  assert.equal(prepareRuns, 1);
  assert.ok(http.sandboxGroups().some((group) => group.name === "qm" && group.region === "oregon" && !group.isDefault));
  assert.ok(creations.every((entry) => entry.sandboxGroupId === "sbg-test"));
  assert.deepEqual(await fake.client.listLive(`qm-app-${app.id}`), []);
  assert.equal((await store.get(app.id))?.attempt, undefined);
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
  const appDir = join(sandbox, "80", "app");
  await mkdir(appDir, { recursive: true });
  assert.equal(execFileSync("npm", ["prefix"], { cwd: appDir, encoding: "utf8" }).trim(), await realpath(appDir));
  const inactive = (await store.get(app.id))!;
  assert.equal(inactive.suspended, true);
  assert.equal(inactive.sandboxId, undefined);
  assert.equal(inactive.attempt, undefined);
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
    sharedFilesystems: [{ name: `qm-app-${app.id}`, mountPath: "/data" }],
  });
  const id = (await store.get(app.id))!.sandboxId!;
  await fake.client.writeFileBytes(id, "/data/persisted.txt", Buffer.from("shared-data"));
  await fake.client.writeFileBytes(id, "/root/80.log", Buffer.from("v1 live output"));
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
  assert.equal((await store.get(app.id))!.attempt, undefined);
  assert.equal(await provider.logs!(app, { tailLines: 10 }), "v1 live output");
  assert.equal((await provider.resolveEndpoint!(app, v2))?.host, original.host);
  assert.equal((await store.get(app.id))!.liveVersion, 1);
  launchFailure = false;
  readinessFailure = true;
  refuseRetirement = true;
  await assert.rejects(provider.apply(app, v2), (error: unknown) => error instanceof AggregateError);
  assert.deepEqual((await store.get(app.id))!.attempt, { sandboxId: id, port: 81 });
  assert.equal((await provider.resolveEndpoint!(app, v2))?.host, original.host);
  assert.equal((await store.get(app.id))!.liveVersion, 1);
  refuseRetirement = false;
  assert.equal((await provider.apply(app, v1)).host, original.host);
  assert.equal(retiredSlots.at(-1), `${id}:81`);
  assert.equal((await store.get(app.id))!.attempt, undefined);
  assert.equal((await provider.resolveEndpoint!(app, v1))?.host, original.host);
  readinessFailure = false;
  refuseRetirement = true;
  await assert.rejects(provider.apply(app, v2), /Retirement.*port 80 is pending/);
  const switched = (await store.get(app.id))!;
  assert.deepEqual(switched.retirement, { sandboxId: id, port: 80 });
  assert.equal(switched.liveVersion, 2);
  assert.equal((await provider.resolveEndpoint!(app, v2))?.host, switched.host);
  await fake.client.writeFileBytes(id, "/root/81.log", Buffer.from("active slot output"));
  assert.equal(await provider.logs!(app, { tailLines: 10 }), "active slot output");
  refuseRetirement = false;
  const updated = await provider.apply(app, v2);
  assert.equal(retiredSlots.at(-1), `${id}:80`);
  assert.equal((await store.get(app.id))!.retirement, undefined);
  assert.notEqual(updated.host, original.host);
  assert.equal((await store.get(app.id))!.sandboxId, id);
  assert.equal((await store.get(app.id))!.liveVersion, 2);
  fake.sandboxes.get(id)!.status = "suspended";
  assert.equal((await provider.resolveEndpoint!(app, v2))?.host, updated.host);
  assert.deepEqual(wakes, [id]);
  onStart = async () => {};
  const v3 = { ...v2, version: 3, commit: "c".repeat(40) };
  app.versions.push(v3);
  app.currentVersion = 3;
  await store.merge(app.id, { runtime: { ...switched.runtime!, digest: "older-runner" } });
  fake.failTerminate(new Error("sandbox retirement refused"), id);
  const sandboxesBeforeRefusedTerminate = fake.sandboxes.size;
  await assert.rejects(provider.apply(app, v3), /sandbox retirement refused/);
  assert.equal(fake.sandboxes.size, sandboxesBeforeRefusedTerminate);
  fake.failTerminate(undefined, id);
  launchFailure = true;
  await assert.rejects(provider.apply(app, v3), /failed candidate/);
  assert.equal((await fake.client.get(id))?.status, "terminated");
  assert.equal(fake.sandboxes.get(`sbx-${sandboxesBeforeRefusedTerminate + 1}`)?.status, "terminated");
  assert.equal((await store.get(app.id))!.attempt, undefined);
  launchFailure = false;
  const replaced = await provider.apply(app, v3);
  const replacedRecord = (await store.get(app.id))!;
  assert.notEqual(replacedRecord.sandboxId, id);
  assert.equal(replacedRecord.retirement, undefined);
  assert.equal((await provider.resolveEndpoint!(app, v3))?.host, replaced.host);
  assert.equal((await fake.client.get(replacedRecord.sandboxId!))?.status, "running");
  assert.equal(
    Buffer.from((await fake.client.readFileBytes(replacedRecord.sandboxId!, "/data/persisted.txt"))!).toString("utf8"),
    "shared-data",
  );
  assert.equal((await fake.client.get(id))?.status, "terminated");
  await store.merge(app.id, { retirement: { sandboxId: replacedRecord.sandboxId!, port: 81 } });
  await provider.sweep!();
  assert.equal(retiredSlots.at(-1), `${replacedRecord.sandboxId}:81`);
  assert.equal((await store.get(app.id))!.retirement, undefined);
  await store.merge(app.id, { suspended: true });
  await provider.sweep!();
  assert.equal((await fake.client.get(replacedRecord.sandboxId!))?.status, "terminated");
  assert.equal((await store.get(app.id))!.sandboxId, undefined);
  assert.deepEqual(await store.get(app.id), inactive);
  launchFailure = true;
  await assert.rejects(provider.apply(app, v2), /failed candidate/);
  assert.equal((await store.get(app.id))!.attempt, undefined);
  assert.deepEqual(await fake.client.listLive(`qm-app-${app.id}`), []);
  launchFailure = false;
  const activeEnv = { ...v2.env, CONNECTION_TOKEN: "injected" };
  const restored = await provider.apply(app, { ...v2, env: activeEnv });
  const restoredId = (await store.get(app.id))!.sandboxId!;
  assert.equal(
    Buffer.from((await fake.client.readFileBytes(restoredId, "/data/persisted.txt"))!).toString("utf8"),
    "shared-data",
  );
  fake.sandboxes.get(restoredId)!.status = "suspended";
  onStart = async () => assert.equal((await fake.client.get(restoredId))?.status, "terminated");
  const alwaysOnEndpoint = await provider.setAlwaysOn!(app, true, { ...v2, env: activeEnv });
  app.alwaysOn = true;
  assert.partialDeepStrictEqual(creations.at(-1), { timeoutSeconds: 0, idleTimeoutSeconds: 0 });
  const alwaysOn = (await store.get(app.id))!;
  assert.equal(alwaysOn.liveVersion, 2);
  assert.equal(alwaysOnEndpoint?.host, alwaysOn.host);
  assert.notEqual(alwaysOn.host, restored.host);
  assert.partialDeepStrictEqual(slots.get(alwaysOn.host!), { commit: v2.commit, runtimeEnv: activeEnv });
  onStart = async () => {};
  assert.equal((await provider.apply(app, { ...v2, env: activeEnv })).host, alwaysOn.host);
  await provider.apply(app, { ...v3, env: activeEnv });
  const v3Host = (await store.get(app.id))!.host!;
  assert.equal((await store.get(app.id))!.sandboxId, alwaysOn.sandboxId);
  await provider.apply(app, v3);
  const rotated = (await store.get(app.id))!;
  assert.equal(rotated.sandboxId, alwaysOn.sandboxId);
  assert.notEqual(rotated.host, v3Host);
  await provider.setAlwaysOn!(app, false, v3);
  assert.partialDeepStrictEqual(creations.at(-1), { timeoutSeconds: 0, idleTimeoutSeconds: 600 });
  assert.equal((await fake.client.get(rotated.sandboxId!))?.status, "terminated");
  const deadId = (await store.get(app.id))!.sandboxId!;
  slots.delete((await store.get(app.id))!.host!);
  assert.equal(await provider.resolveEndpoint!(app, v3), null);
  assert.equal(await provider.resolveEndpoint!(app, v3), null);
  assert.equal((await fake.client.get(deadId))?.status, "running");
  const recovered = await provider.apply(app, v3);
  assert.notEqual((await store.get(app.id))!.sandboxId, deadId);
  assert.equal((await fake.client.get(deadId))?.status, "terminated");
  assert.equal((await provider.resolveEndpoint!(app, v3))?.host, recovered.host);
  await provider.destroy(app);
  await provider.apply(app, v3);
  let probeCalls = 0;
  const cachedProvider = createRenderDeployProvider({
    apiKey: "test",
    workspaceId: "team",
    store,
    sandboxClient: client,
    artifacts: { prepare: async () => assert.fail(), revoke: async () => {}, authorizes: async () => false },
    fetchImpl: async (input) => {
      probeCalls++;
      const slot = slots.get(new URL(String(input)).hostname);
      return slot
        ? new Response(null, { status: 204, headers: { "x-qm-render-app-ready": slot.nonce } })
        : new Response(null, { status: 503 });
    },
  });
  assert.ok(await cachedProvider.resolveEndpoint!(app, v3));
  assert.ok(await cachedProvider.resolveEndpoint!(app, v3));
  assert.equal(probeCalls, 1);
  const liveBeforeCrash = (await store.get(app.id))!;
  const staleRunnerSnapshot = await client.createSnapshot(
    liveBeforeCrash.sandboxId!,
    "qm-app-runner-0000000000000000",
    "runtime",
  );
  let oldLiveDuringRebuild: string | undefined;
  const rebuilding = createRenderDeployProvider({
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
      const slot = slots.get(new URL(String(input)).hostname);
      return slot
        ? new Response(null, { status: 204, headers: { "x-qm-render-app-ready": slot.nonce } })
        : new Response(null, { status: 503 });
    },
  });
  for (const snapshot of fake.snapshots.values()) {
    if (snapshot.id !== staleRunnerSnapshot.id && fake.snapshotSource(snapshot.id)?.name.startsWith("qm-app-runner-"))
      await fake.client.deleteSnapshot(snapshot);
  }
  await rebuilding.setAlwaysOn!(app, false, v3);
  assert.equal(oldLiveDuringRebuild, "running");
  assert.equal(fake.snapshots.has(staleRunnerSnapshot.id), false);
  const afterRebuild = (await store.get(app.id))!;
  await store.put(app.id, {
    ...afterRebuild,
    suspended: true,
    host: undefined,
    runtime: undefined,
    retirement: { sandboxId: afterRebuild.sandboxId!, port: 81 },
  });
  await provider.sweep!();
  assert.equal((await fake.client.get(afterRebuild.sandboxId!))?.status, "terminated");
  assert.equal((await store.get(app.id))?.sandboxId, undefined);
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
    async importImage(source, name) {
      fake.publishImage(source, source.slice(source.lastIndexOf("@") + 1));
      return sdk.importImage(source, name);
    },
    async writeTarBytes(id, dir, archive, signal) {
      if (dir === "/data") {
        const entry = (await parseTar(archive)).find((item) => item.path === "app.db");
        if (entry) uploaded.push(entry.data);
        await fake.client.writeTarBytes(id, "/data", archive);
        return;
      }
      return sdk.writeTarBytes(id, "/root/runner", archive, signal);
    },
    async execCommand(id, command) {
      if (command.includes("test -f /data/app.db")) {
        const present = await fake.client.readFileBytes(id, "/data/app.db");
        return { exitCode: 0, stdout: present ? "present\n" : "absent\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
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

test("Render app runtime finishes importing its image even if the workspace default sandbox group is in another region", async (t) => {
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
