import { test } from "node:test";
import assert from "node:assert/strict";
import type { DeployProvider } from "../src/deploy/deploy-provider.ts";
import { scopeId } from "../src/types.ts";
import { testDeployService } from "./support/deploy-service.ts";

function svc(managedScaleToZero: boolean) {
  let destroys = 0;
  const provider: DeployProvider = {
    profile: { managedScaleToZero },
    apply: async () => ({ host: "127.0.0.1", port: 5000 }),
    destroy: async () => {
      destroys++;
    },
  };
  const { deploy, deployStore } = testDeployService({ provider });
  return {
    deploy,
    deployStore,
    get destroys() {
      return destroys;
    },
  };
}

const future = Date.now() + 1_000_000;

test("unmanaged provider: an idle app is reaped (destroyed, stopped, endpoint cleared)", async () => {
  const { deploy, deployStore } = svc(false);
  const d = await deploy.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
  });
  assert.equal((await deployStore.get(d.id))!.status, "running");

  const stopped = await deploy.reapIdleApps(60_000, future);
  assert.equal(stopped, 1);
  assert.equal((await deployStore.get(d.id))!.status, "stopped");
  assert.equal((await deployStore.get(d.id))!.endpoint, null);
});

test("managed provider: reap is a no-op — the platform sleeps/wakes it, endpoint stays valid", async () => {
  const { deploy, deployStore, destroys } = svc(true);
  const d = await deploy.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
  });

  const stopped = await deploy.reapIdleApps(60_000, future);
  assert.equal(stopped, 0);
  assert.equal(destroys, 0);
  assert.equal((await deployStore.get(d.id))!.status, "running");
  assert.deepEqual((await deployStore.get(d.id))!.endpoint, { host: "127.0.0.1", port: 5000 });
});

test("unmanaged provider: an always-on app is never reaped", async () => {
  const { deploy, deployStore } = svc(false);
  const d = await deploy.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
  });
  await deploy.setAppAlwaysOn(d.id, true);

  const stopped = await deploy.reapIdleApps(60_000, future);
  assert.equal(stopped, 0);
  assert.equal((await deployStore.get(d.id))!.status, "running");
});
