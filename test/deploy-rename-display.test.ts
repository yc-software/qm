import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/api/app.ts";
import { createInsecureTestServer } from "../src/api/server.ts";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import { scopeId } from "../src/types.ts";
import { mintSignedPayload } from "../src/auth/signed-token.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { testDeployBackings, testDatabaseUrl } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { testCore } from "./support/build-app.ts";

function svc() {
  const deployStore = createDeployStore(testDeployBackings());
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()));
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore,
    provider: {
      profile: { managedScaleToZero: false },
      apply: async () => ({ host: "127.0.0.1", port: 20000 }),
      destroy: async () => {},
    },
    auditLog: { record() {}, events: async () => [], tail: async () => [] },
    acl,
    deployDir: mkdtempSync(join(tmpdir(), "rn-")),
  });
  return { deploy, deployStore };
}

const make = (deploy: ReturnType<typeof svc>["deploy"], name: string) =>
  deploy.deploy({ ownerScopeId: scopeId("personal", "U1"), createdBy: "U1", entrypoint: "x", files: [], name });

test("renameApp moves the URL slug by id, keeping the immutable id", async () => {
  const s = svc();
  const d = await make(s.deploy, "old-slug");
  const r = await s.deploy.renameApp(d.id, "new-slug");
  assert.equal(r.id, d.id, "same app");
  assert.equal(r.name, "new-slug");
  assert.equal(await s.deployStore.getByName("old-slug"), null, "old slug no longer resolves");
  assert.equal((await s.deployStore.getByName("new-slug"))!.id, d.id);
});

test("renameApp rejects a taken slug, an invalid slug, and an unknown id", async () => {
  const s = svc();
  const a = await make(s.deploy, "alpha");
  await make(s.deploy, "beta");
  await assert.rejects(() => s.deploy.renameApp(a.id, "beta"), /name taken/);
  await assert.rejects(() => s.deploy.renameApp(a.id, "Bad_Slug"), /invalid app name/);
  await assert.rejects(() => s.deploy.renameApp("nope", "ok-slug"), /unknown app/);
});

test("setAppDisplayName sets the label, then clears it (independent of the slug)", async () => {
  const s = svc();
  const d = await make(s.deploy, "my-app");
  const set = await s.deploy.setAppDisplayName(d.id, "My Cool App");
  assert.equal(set.displayName, "My Cool App");
  assert.equal(set.name, "my-app", "the URL slug is untouched");
  const cleared = await s.deploy.setAppDisplayName(d.id, "");
  assert.equal(cleared.displayName, undefined, "empty clears the label (falls back to name/id)");
  assert.equal(cleared.name, "my-app");
});

test("HTTP: the /name (slug) route does not shadow /display-name", async () => {
  const s = svc();
  const app = createApp({
    deploy: s.deploy,
  } as unknown as Parameters<typeof createApp>[0]);
  const identitySecret = "deployment-route-identity-secret";
  const server = createInsecureTestServer(app, {
    ...testCore(),
    portalIdentitySecret: identitySecret,
    requireSignedPortalIdentity: true,
  });
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const identity = await mintSignedPayload({ p: "U1", exp: Date.now() + 60_000 }, identitySecret);
  const post = (path: string, body: unknown) =>
    fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-portal-identity": identity },
      body: JSON.stringify(body),
    });
  try {
    const d = await make(s.deploy, "my-app");
    const dn = await post(`/v1/apps/${d.id}/display-name`, { displayName: "Pretty" });
    assert.equal(dn.status, 200);
    const dnBody = (await dn.json()) as { app: { name?: string; displayName?: string } };
    assert.equal(dnBody.app.displayName, "Pretty");
    assert.equal(dnBody.app.name, "my-app", "the URL slug is untouched");
    const rn = await post(`/v1/apps/${d.id}/name`, { name: "new-slug" });
    assert.equal(rn.status, 200);
    const rnBody = (await rn.json()) as { app: { name?: string; displayName?: string } };
    assert.equal(rnBody.app.name, "new-slug");
    assert.equal(rnBody.app.displayName, "Pretty");
    const icon = { kind: "emoji", value: "📌" };
    const iconOf = async (res: Response) => ((await res.json()) as { app: { icon?: unknown } }).app.icon;
    assert.deepEqual(await iconOf(await post(`/v1/apps/${d.id}/icon`, { icon })), icon);
    assert.equal((await post(`/v1/apps/${d.id}/icon`, { icon: { kind: "emoji", value: "two words" } })).status, 400);
    assert.equal((await post(`/v1/apps/${d.id}/icon`, {})).status, 400);
    assert.deepEqual((await s.deployStore.get(d.id))!.icon, icon, "a refused icon changes nothing");
    assert.equal(await iconOf(await post(`/v1/apps/${d.id}/icon`, { icon: null })), undefined);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("setAppDisplayName rejects an over-long or control-char label, and an unknown id", async () => {
  const s = svc();
  const d = await make(s.deploy, "app");
  await assert.rejects(() => s.deploy.setAppDisplayName(d.id, "x".repeat(61)), /too long/);
  await assert.rejects(() => s.deploy.setAppDisplayName(d.id, "badname"), /control characters/);
  await assert.rejects(() => s.deploy.setAppDisplayName("nope", "label"), /unknown app/);
});
