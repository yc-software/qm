import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import type { DeployProvider } from "../src/deploy/deploy-provider.ts";
import type { DeployEndpoint } from "../src/deploy/deploy-store.ts";
import { scopeId } from "../src/types.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { testDeployBackings, testDatabaseUrl } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";

function svc(
  opts: {
    managedScaleToZero?: boolean;
    resolve?: () => Promise<DeployEndpoint | null>;
    setAlwaysOn?: DeployProvider["setAlwaysOn"];
    apply?: DeployProvider["apply"];
    rotationDue?: DeployProvider["rotationDue"];
    park?: DeployProvider["park"];
  } = {},
) {
  const deployStore = createDeployStore(testDeployBackings());
  let applies = 0;
  let resolves = 0;
  const provider: DeployProvider = {
    profile: { managedScaleToZero: opts.managedScaleToZero ?? true },
    apply: async (d, version) => {
      applies++;
      if (opts.apply) return opts.apply(d, version);
      return { host: "127.0.0.1", port: 5000 };
    },
    destroy: async () => {},
    ...(opts.setAlwaysOn ? { setAlwaysOn: opts.setAlwaysOn } : {}),
    ...(opts.rotationDue ? { rotationDue: opts.rotationDue } : {}),
    ...(opts.park ? { park: opts.park } : {}),
    ...(opts.resolve
      ? {
          resolveEndpoint: async () => {
            resolves++;
            return opts.resolve!();
          },
        }
      : {}),
  };
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore,
    provider,
    auditLog: { record() {}, events: async () => [], tail: async () => [] },
    acl: createAclStore(createPostgresGrantStore(testDatabaseUrl())),
    deployDir: mkdtempSync(join(tmpdir(), "always-on-")),
  });
  return {
    deploy,
    deployStore,
    get applies() {
      return applies;
    },
    get resolves() {
      return resolves;
    },
  };
}

const owner = { ownerScopeId: scopeId("personal", "U1"), createdBy: "U1" };

for (const operation of ["redeploy", "rollback"] as const) {
  for (const initial of [false, true]) {
    test(`failed ${operation} preserves always-on=${initial} and permits a subsequent settings retry`, async () => {
      let reject = false;
      const seen: Array<boolean | undefined> = [];
      const toggled: Array<{ enabled: boolean; version?: number }> = [];
      const { deploy, deployStore } = svc({
        apply: async (d) => {
          seen.push(d.alwaysOn);
          if (reject) throw new Error("publication failed");
          return { host: "127.0.0.1", port: 5000 };
        },
        setAlwaysOn: async (_d, enabled, version) => {
          toggled.push({ enabled, version: version?.version });
        },
      });
      const d = await deploy.deploy({ ...owner, entrypoint: "first", files: [], alwaysOn: initial });
      await deploy.redeploy(d.id, { entrypoint: "second", files: [] });
      const accepted = (await deployStore.get(d.id))!;
      reject = true;
      await assert.rejects(
        operation === "redeploy"
          ? deploy.redeploy(d.id, { entrypoint: "third", files: [], alwaysOn: !initial })
          : deploy.rollbackApp(d.id, 1, { alwaysOn: !initial }),
        /publication failed/,
      );
      assert.equal(seen.at(-1), !initial);
      const after = (await deployStore.get(d.id))!;
      assert.equal(!!after.alwaysOn, initial);
      assert.equal(after.appliedVersion, accepted.appliedVersion);
      assert.deepEqual(after.endpoint, accepted.endpoint);
      await deploy.setAppAlwaysOn(d.id, !initial);
      assert.deepEqual(toggled, [{ enabled: !initial, version: accepted.appliedVersion }]);
      assert.equal((await deployStore.get(d.id))!.alwaysOn, !initial);
    });
  }
}

test("setAppAlwaysOn flips the flag on and off, and persists", async () => {
  const { deploy, deployStore } = svc();
  const d = await deploy.deploy({ ...owner, entrypoint: "x", files: [] });
  assert.equal((await deployStore.get(d.id))!.alwaysOn, undefined);

  const on = await deploy.setAppAlwaysOn(d.id, true);
  assert.equal(on.alwaysOn, true);
  assert.equal((await deployStore.get(d.id))!.alwaysOn, true);

  const off = await deploy.setAppAlwaysOn(d.id, false);
  assert.ok(!off.alwaysOn);
  assert.ok(!(await deployStore.get(d.id))!.alwaysOn);
});

test("deployOrUpdate carries alwaysOn on create and on update", async () => {
  const { deploy, deployStore } = svc();
  const d = await deploy.deployOrUpdate({ ...owner, name: "warm-app", entrypoint: "x", files: [], alwaysOn: true });
  assert.equal((await deployStore.get(d.id))!.alwaysOn, true);

  await deploy.deployOrUpdate({
    ...owner,
    name: "warm-app",
    entrypoint: "x",
    files: [],
    expected: { id: d.id, version: 1 },
  });
  assert.equal((await deployStore.get(d.id))!.alwaysOn, true);

  await deploy.deployOrUpdate({
    ...owner,
    name: "warm-app",
    entrypoint: "x",
    files: [],
    alwaysOn: false,
    expected: { id: d.id, version: 2 },
  });
  assert.ok(!(await deployStore.get(d.id))!.alwaysOn);
});

test("alwaysOn is visible to the provider at first launch (not applied after the fact)", async () => {
  const deployStore = createDeployStore(testDeployBackings());
  const seen: Array<boolean | undefined> = [];
  const provider: DeployProvider = {
    profile: { managedScaleToZero: true },
    apply: async (d) => {
      seen.push(d.alwaysOn);
      return { host: "127.0.0.1", port: 5000 };
    },
    destroy: async () => {},
  };
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore,
    provider,
    auditLog: { record() {}, events: async () => [], tail: async () => [] },
    acl: createAclStore(createPostgresGrantStore(testDatabaseUrl())),
    deployDir: mkdtempSync(join(tmpdir(), "always-on-")),
  });
  await deploy.deployOrUpdate({ ...owner, name: "warm-launch", entrypoint: "x", files: [], alwaysOn: true });
  assert.deepEqual(seen, [true]);
});

test("rename and rollback branches carry alwaysOn too", async () => {
  const { deploy, deployStore } = svc();
  const d = await deploy.deployOrUpdate({ ...owner, name: "app-a", entrypoint: "x", files: [] });
  await deploy.deployOrUpdate({
    ...owner,
    name: "app-a",
    entrypoint: "x",
    files: [],
    expected: { id: d.id, version: 1 },
  });
  const expected = { id: d.id, version: 2 };

  await deploy.deployOrUpdate({ ...owner, name: "app-b", expected, renameFrom: "app-a", alwaysOn: true });
  assert.equal((await deployStore.get(d.id))!.alwaysOn, true);

  await deploy.deployOrUpdate({ ...owner, name: "app-b", expected, rollbackTo: 1, alwaysOn: false });
  assert.ok(!(await deployStore.get(d.id))!.alwaysOn);
});

test("reaper re-checks alwaysOn under the deploy lock (no stale-snapshot destroy)", async () => {
  const deployStore = createDeployStore(testDeployBackings());
  let destroys = 0;
  const provider: DeployProvider = {
    profile: { managedScaleToZero: false },
    apply: async () => ({ host: "127.0.0.1", port: 5000 }),
    destroy: async () => {
      destroys++;
    },
  };
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore,
    provider,
    auditLog: { record() {}, events: async () => [], tail: async () => [] },
    acl: createAclStore(createPostgresGrantStore(testDatabaseUrl())),
    deployDir: mkdtempSync(join(tmpdir(), "always-on-")),
  });
  const d = await deploy.deploy({ ...owner, entrypoint: "x", files: [] });

  const realList = deployStore.list.bind(deployStore);
  deployStore.list = async () => {
    const listed = await realList();
    await deployStore.setAlwaysOn(d.id, true);
    return listed.map((row) => ({ ...row, alwaysOn: undefined }));
  };
  const stopped = await deploy.reapIdleApps(1, Date.now() + 1_000_000);
  assert.equal(stopped, 0);
  assert.equal(destroys, 0);
  assert.equal((await deployStore.get(d.id))!.status, "running");
});

test("maintainApps re-ensures a live endpoint only for running always-on apps", async () => {
  const ctx = svc({ resolve: async () => ({ host: "127.0.0.1", port: 5001 }) });
  const { deploy } = ctx;
  const cold = await deploy.deploy({ ...owner, entrypoint: "x", files: [] });
  const warm = await deploy.deploy({ ...owner, entrypoint: "x", files: [] });
  await deploy.setAppAlwaysOn(warm.id, true);
  const resolvesBefore = ctx.resolves;

  const warmed = await deploy.maintainApps();
  assert.equal(warmed, 1);
  assert.equal(ctx.resolves, resolvesBefore + 1);
  assert.ok(cold.id !== warm.id);
});

test("maintainApps skips an app whose flag was turned off after it was claimed", async () => {
  const ctx = svc({ resolve: async () => null });
  const { deploy, deployStore } = ctx;
  const d = await deploy.deploy({ ...owner, entrypoint: "x", files: [] });
  await deploy.setAppAlwaysOn(d.id, true);
  const realList = deployStore.list.bind(deployStore);
  deployStore.list = async () => {
    const listed = await realList();
    await deployStore.setAlwaysOn(d.id, false);
    return listed;
  };
  const appliesBefore = ctx.applies;
  const warmed = await deploy.maintainApps();
  assert.equal(warmed, 0);
  assert.equal(ctx.applies, appliesBefore);
});

test("maintainApps relaunches when the platform has torn the app down", async () => {
  const ctx = svc({ resolve: async () => null });
  const { deploy, deployStore } = ctx;
  const d = await deploy.deploy({ ...owner, entrypoint: "x", files: [] });
  await deploy.setAppAlwaysOn(d.id, true);
  const appliesBefore = ctx.applies;

  const warmed = await deploy.maintainApps();
  assert.equal(warmed, 1);
  assert.ok(ctx.applies > appliesBefore, "expected a re-apply when no live endpoint exists");
  assert.equal((await deployStore.get(d.id))!.status, "running");
});

test("maintainApps replaces a due app's machine in the background and parks the replacement", async () => {
  const due = new Set<string>();
  const parked: string[] = [];
  const ctx = svc({
    rotationDue: async (d) => due.has(d.id),
    park: async (d) => {
      parked.push(d.id);
      due.delete(d.id);
    },
  });
  const { deploy, deployStore } = ctx;
  const stale = await deploy.deploy({ ...owner, entrypoint: "x", files: [] });
  await deploy.deploy({ ...owner, entrypoint: "x", files: [] });
  due.add(stale.id);
  const appliesBefore = ctx.applies;

  const maintained = await deploy.maintainApps();
  assert.equal(maintained, 1, "only the due app is rotated");
  assert.equal(ctx.applies, appliesBefore + 1);
  assert.equal((await deployStore.get(stale.id))!.status, "running");
  assert.deepEqual(parked, [stale.id], "the replacement is suspended so the next visit is a fast resume");
});

test("always-on reaches the provider before persisting and retains the flag on failure", async () => {
  const seen: Array<{ enabled: boolean; version?: number }> = [];
  let reject = false;
  const { deploy, deployStore } = svc({
    setAlwaysOn: async (_d, enabled, version) => {
      if (reject) throw new Error("provider unavailable");
      seen.push({ enabled, version: version?.version });
      return { host: "127.0.0.1", port: enabled ? 5001 : 5002 };
    },
  });
  const d = await deploy.deploy({ ...owner, entrypoint: "x", files: [] });
  await deploy.setAppAlwaysOn(d.id, true);
  assert.deepEqual(seen, [{ enabled: true, version: 1 }]);
  assert.equal((await deployStore.get(d.id))!.endpoint?.port, 5001);
  reject = true;
  await assert.rejects(deploy.setAppAlwaysOn(d.id, false), /provider unavailable/);
  assert.equal((await deployStore.get(d.id))!.alwaysOn, true);
  await deploy.archiveApp(d.id);
  await deploy.setAppAlwaysOn(d.id, false);
  assert.equal((await deployStore.get(d.id))!.alwaysOn, false);
  assert.deepEqual(seen, [{ enabled: true, version: 1 }]);
});

test("repair publication and rollback apply always-on with the version instead of restarting the old app", async () => {
  const { deploy, deployStore } = svc({
    setAlwaysOn: async () => {
      throw new Error("old runtime is broken");
    },
  });
  const d = await deploy.deployOrUpdate({ ...owner, name: "repair-app", entrypoint: "first", files: [] });
  await deploy.deployOrUpdate({
    ...owner,
    name: "repair-app",
    expected: { id: d.id, version: 1 },
    entrypoint: "fixed",
    files: [],
    alwaysOn: true,
  });
  assert.equal((await deployStore.get(d.id))!.alwaysOn, true);
  await deploy.deployOrUpdate({
    ...owner,
    name: "repair-app",
    expected: { id: d.id, version: 2 },
    rollbackTo: 1,
    alwaysOn: false,
  });
  assert.equal((await deployStore.get(d.id))!.alwaysOn, false);
  assert.equal((await deployStore.get(d.id))!.appliedVersion, 1);
});
