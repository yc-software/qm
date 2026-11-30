import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/api/app.ts";
import { createInsecureTestServer } from "../src/api/server.ts";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDeployService, THUMBNAIL_MAX_BYTES } from "../src/deploy/deploy-service.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { scopeId } from "../src/types.ts";
import { mintSignedPayload } from "../src/auth/signed-token.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { testDatabaseUrl, testDeployBackings, testMap } from "./support/test-database.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { testCore } from "./support/build-app.ts";

function svc() {
  const deployStore = createDeployStore(testDeployBackings());
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()));
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore,
    provider: {
      profile: { managedScaleToZero: false },
      apply: async () => ({ host: "127.0.0.1", port: 5000 }),
      destroy: async () => {},
    },
    auditLog: { record() {}, events: async () => [], tail: async () => [] },
    acl,
    deployDir: mkdtempSync(join(tmpdir(), "thumbnail-")),
  });
  return { deploy, deployStore, acl };
}

const owner = { ownerScopeId: scopeId("personal", "U1"), createdBy: "U1" };
const files = [{ path: "server.js", data: new TextEncoder().encode("listen") }];
const card = "<style>body{width:360px;height:220px;margin:0;background:#123}</style><body><h1>Board</h1></body>";

test("an empty or oversized thumbnail is refused before anything is published", async () => {
  const { deploy, deployStore } = svc();
  const publish = (thumbnail: string) =>
    deploy.deployOrUpdate({ ...owner, name: "board", entrypoint: "node server.js", files, thumbnail });
  await assert.rejects(publish("  "), /non-empty HTML/);
  await assert.rejects(publish("x".repeat(THUMBNAIL_MAX_BYTES + 1)), /THUMBNAIL_MAX_BYTES allows 32768/);
  assert.equal(await deployStore.getByName("board"), null);
});

test("a published thumbnail survives republishing, is replaced over HTTP by a manager, and is served as sandboxed HTML", async () => {
  const { deploy, acl } = svc();
  const app = createApp({
    deploy,
    acl,
    directory: createPostgresDirectoryStore(testDatabaseUrl()),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
  } as unknown as Parameters<typeof createApp>[0]);
  const identitySecret = "deployment-thumbnail-identity-secret";
  const server = createInsecureTestServer(app, {
    ...testCore(),
    portalIdentitySecret: identitySecret,
    requireSignedPortalIdentity: true,
  });
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const call = async (person: string, path: string, body?: unknown) =>
    fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: {
        "content-type": "application/json",
        "x-portal-identity": await mintSignedPayload({ p: person, exp: Date.now() + 60_000 }, identitySecret),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  try {
    const bare = await deploy.deploy({ ...owner, entrypoint: "node server.js", files });
    assert.equal((await call("U1", `/v1/apps/${bare.id}/thumbnail`)).status, 404);

    const published = { ...owner, name: "board", entrypoint: "node server.js", files };
    const created = await deploy.deployOrUpdate({ ...published, thumbnail: "<body>first</body>" });
    const kept = await deploy.deployOrUpdate(published);
    assert.equal(kept.currentVersion, 2);
    assert.equal(kept.thumbnail, "<body>first</body>");
    assert.equal(kept.thumbnailAt, created.thumbnailAt);

    const path = `/v1/apps/${created.id}/thumbnail`;
    assert.equal((await call("U2", path, { thumbnail: card })).status, 403);
    assert.equal((await call("U1", path, { thumbnail: 7 })).status, 400);
    const set = await call("U1", path, { thumbnail: card });
    assert.equal(set.status, 200);
    const view = ((await set.json()) as { app: { thumbnailAt: number; thumbnail?: string; currentVersion: number } })
      .app;
    assert.equal(view.thumbnail, undefined);
    assert.equal(view.currentVersion, 2);
    const row = (await app.listAppsForViewer(tenant, { actorId: "U1" })).find((x) => x.id === created.id);
    assert.equal(row?.thumbnailAt, view.thumbnailAt);

    const read = await call("U1", `${path}?at=${view.thumbnailAt}`);
    assert.equal(await read.text(), card);
    assert.match(read.headers.get("content-type")!, /^text\/html/);
    assert.match(read.headers.get("content-security-policy")!, /^sandbox; default-src 'none'/);
    assert.match(read.headers.get("cache-control")!, /immutable/);
    assert.equal((await call("U1", path)).headers.get("cache-control"), "no-store");
    assert.equal((await call("U2", path)).status, 404);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
