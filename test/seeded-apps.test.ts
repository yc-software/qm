import assert from "node:assert/strict";
import { test } from "node:test";
import "./support/auto-fake-sprites.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAclStore } from "../src/acl/acl-store.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import type { DeployEndpoint, DeployProvider } from "../src/deploy/deploy-provider.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { ensureSeededApp, seedFingerprint } from "../src/deploy/seeded-apps.ts";
import type { DeployService } from "../src/deploy/deploy-service.ts";
import { createDeployStore, type PublishedApp } from "../src/deploy/deploy-store.ts";
import { testDeployBackings } from "./support/test-database.ts";
import type { AdvisoryLock } from "../src/persistence/advisory-lock.ts";
import { personalScope } from "../src/types.ts";

const signOff = async () => true;

function fakeDeploy() {
  const apps = new Map<string, PublishedApp & { env?: Record<string, string>; paths?: string[] }>();
  const calls: string[] = [];
  const deploy = {
    setAppSeedHash: async (id: string, seedHash: string) => void Object.assign(apps.get(id)!, { seedHash }),
    source: async () => null,
    seededApp: async (createdBy: string, seed: string) =>
      [...apps.values()].find((d) => d.createdBy === createdBy && d.seed === seed) ?? null,
    deploy: async (input: Parameters<DeployService["deploy"]>[0]) => {
      calls.push("deploy");
      const d = {
        id: `app-${apps.size + 1}`,
        ownerScopeId: input.ownerScopeId,
        createdBy: input.createdBy,
        ...(input.seed ? { seed: input.seed } : {}),
        ...(input.seedHash ? { seedHash: input.seedHash } : {}),
        ...(input.seedLoan ? { connectors: input.seedLoan.hosts } : {}),
        currentVersion: 1,
        status: "running",
        endpoint: null,
        versions: [],
        env: input.stampEnv,
        paths: input.files.map((f) => f.path).sort(),
      } as PublishedApp & { env?: Record<string, string>; paths?: string[] };
      apps.set(d.id, d);
      return d;
    },
    redeploy: async (id: string) => {
      calls.push("redeploy");
      return apps.get(id)!;
    },
    setAppDisplayName: async (id: string, displayName: string) => Object.assign(apps.get(id)!, { displayName }),
    setAppEmbedAncestors: async (id: string, embedAncestors: string[]) =>
      Object.assign(apps.get(id)!, { embedAncestors }),
  } as unknown as DeployService;
  const lock = { withLock: (_key: string, fn: () => Promise<unknown>) => fn() } as unknown as AdvisoryLock;
  return { deps: { deploy, lock, publicWebUrl: "https://qm.example.com/ui" }, calls };
}

test("a person's seeded calendar is created once, lent Google, and reset in place", async () => {
  const { deps, calls } = fakeDeploy();
  const first = (await ensureSeededApp(deps, "ada@example.com", "calendar", { signOff })).app as PublishedApp & {
    env?: Record<string, string>;
    paths?: string[];
  };
  assert.deepEqual(
    [first.seed, first.ownerScopeId, first.displayName, first.connectors, first.embedAncestors, first.env],
    [
      "calendar",
      personalScope("ada@example.com"),
      "Calendar",
      ["www.googleapis.com"],
      ["https://qm.example.com"],
      { QM_APP_OWNER: "ada@example.com" },
    ],
  );
  assert.ok(first.paths?.includes("server.mjs") && first.paths.includes("public/app.js"));
  assert.equal((await ensureSeededApp(deps, "ada@example.com", "calendar", { signOff })).app.id, first.id);
  delete first.connectors;
  assert.equal((await ensureSeededApp(deps, "ada@example.com", "calendar", { signOff })).app.connectors, undefined);
  first.displayName = "My week";
  assert.equal((await ensureSeededApp(deps, "ada@example.com", "calendar", { reset: true, signOff })).app.id, first.id);
  assert.equal(first.displayName, "My week", "a reset keeps the name its owner gave the app");
  assert.notEqual((await ensureSeededApp(deps, "bo@example.com", "calendar", { signOff })).app.id, first.id);
  assert.deepEqual(calls, ["deploy", "redeploy", "deploy"]);
  await assert.rejects(
    ensureSeededApp(deps, "ada@example.com", "toString", { signOff }),
    /no seeded app named toString/,
  );
});

test("the store finds a person's seeded app whatever the case of their address", async () => {
  const store = createDeployStore(testDeployBackings());
  const version = { entrypoint: "node server.mjs", snapshotDir: "/tmp/seed", files: [] };
  const ada = personalScope("ada@example.com");
  const seeded = await store.create({ ...version, ownerScopeId: ada, createdBy: "ada@example.com", seed: "calendar" });
  await store.create({ ...version, ownerScopeId: ada, createdBy: "ada@example.com" });
  assert.equal((await store.findSeeded("Ada@Example.com", "calendar"))?.id, seeded.id);
  assert.equal(await store.findSeeded("ada@example.com", "inbox"), null);
  assert.equal(await store.findSeeded("bo@example.com", "calendar"), null);
});

function realDeploy() {
  const endpoint: DeployEndpoint = { host: "body", port: 443, tls: true };
  const provider: DeployProvider = {
    profile: { managedScaleToZero: true },
    apply: async () => {
      throw new Error("git-backed versions are reconciled");
    },
    applyBundle: async () => endpoint,
    resolveEndpoint: async () => endpoint,
    destroy: async () => {},
    liveEdit: async () => true,
  };
  const deployStore = createDeployStore(testDeployBackings());
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore,
    provider,
    auditLog: { record: () => {}, events: async () => [], tail: async () => [] },
    acl: createAclStore(createPostgresGrantStore(testDatabaseUrl())),
    deployDir: mkdtempSync(join(tmpdir(), "seeded-apps-")),
  });
  const lock = { withLock: (_key: string, fn: () => Promise<unknown>) => fn() } as unknown as AdvisoryLock;
  return { deploy, deps: { deploy, lock } };
}

test("an interrupted Calendar sign-off leaves no partial installation and a refusal survives reopen", async () => {
  const { deploy, deps } = realDeploy();
  const ada = "ada@example.com";
  await assert.rejects(
    ensureSeededApp(deps, ada, "calendar", {
      signOff: async () => {
        throw new Error("interrupted");
      },
    }),
    /interrupted/,
  );
  assert.equal(await deploy.seededApp(ada, "calendar"), null);
  const { app } = await ensureSeededApp(deps, ada, "calendar", { signOff: async () => false });
  assert.equal(app.connectors, undefined);
  assert.equal((await ensureSeededApp(deps, ada, "calendar", { signOff })).app.connectors, undefined);
});

test("a seeded calendar follows QM's version until the person changes it, then waits for them", async () => {
  const { deploy, deps } = realDeploy();
  const ada = "ada@example.com";
  const open = (reset = false) => ensureSeededApp(deps, ada, "calendar", { signOff, reset });
  const fingerprint = async (id: string) => seedFingerprint((await deploy.source(id, []))!.tree);
  const edit = (id: string, css: string) =>
    deploy.editSource(id, ada, async () => ({
      files: [{ path: "public/app.css", data: Buffer.from(css) }],
      deletedPaths: [],
    }));

  const first = await open();
  assert.deepEqual(first.app.connectors, ["www.googleapis.com"]);
  const original = await fingerprint(first.app.id);
  assert.equal(first.app.seedHash, original, "the copy remembers which QM version it came from");
  assert.deepEqual([first.customized, first.updateAvailable], [false, false]);
  const reopened = await ensureSeededApp(deps, "Ada@Example.com", "calendar", { signOff });
  assert.equal(reopened.app.id, first.app.id);
  assert.equal(reopened.customized, false);

  await deploy.setAppConnectors(first.app.id, [], { createdBy: ada, signOff });
  assert.equal((await open()).app.connectors, undefined);
  await edit(first.app.id, "body { color: teal; }\n");
  await deploy.setAppSeedHash(first.app.id, await fingerprint(first.app.id));
  const followed = await open();
  assert.deepEqual([followed.app.id, followed.customized, followed.updateAvailable], [first.app.id, false, false]);
  assert.equal(await fingerprint(first.app.id), original, "it now runs QM's current calendar");
  assert.equal(followed.app.connectors, undefined);

  await edit(first.app.id, "body { color: plum; }\n");
  const mine = await open();
  assert.deepEqual([mine.customized, mine.updateAvailable], [true, false]);
  assert.notEqual(await fingerprint(first.app.id), original);

  await deploy.setAppSeedHash(first.app.id, "an-older-qm-version");
  const offered = await open();
  assert.deepEqual([offered.customized, offered.updateAvailable], [true, true]);
  assert.notEqual(await fingerprint(first.app.id), original, "their edits are still live");

  const reset = await open(true);
  assert.deepEqual([reset.app.id, reset.customized, reset.updateAvailable], [first.app.id, false, false]);
  assert.equal(await fingerprint(first.app.id), original);
  assert.equal(reset.app.connectors, undefined);
});

test("a calendar with custom launch settings waits for reset, which keeps Google disconnected", async () => {
  const { deploy, deps } = realDeploy();
  const open = (reset = false) => ensureSeededApp(deps, "ada@example.com", "calendar", { signOff, reset });
  const { app } = await open();
  const { tree } = (await deploy.source(app.id))!;
  const { files } = (await deploy.source(
    app.id,
    tree.map((f) => f.path),
  ))!;
  await deploy.redeploy(app.id, {
    actor: "bo@example.com",
    files,
    entrypoint: "node alternate.mjs",
    env: { THEME: "teal" },
    homeFiles: [{ path: "theme", data: "teal" }],
  });
  const reopened = await open();
  assert.equal(reopened.customized, true);
  assert.equal(reopened.app.connectors, undefined);
  const { app: reset } = await open(true);
  const version = reset.versions.at(-1)!;
  assert.equal(version.entrypoint, "node server.mjs");
  assert.deepEqual(version.env, { QM_APP_OWNER: "ada@example.com" });
  assert.equal(version.homeDir, undefined);
  assert.equal(reset.connectors, undefined);
});
