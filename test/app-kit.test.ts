import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo, Server } from "node:net";
import { createApp } from "../src/api/app.ts";
import { createInsecureTestServer } from "../src/api/server.ts";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { scopeId } from "../src/types.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testDatabaseUrl, testDeployBackings, testMap } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { testCore } from "./support/build-app.ts";

const page = (classes: string) => `<link rel="stylesheet" href="__qm_kit/v1/app.css"><div class="${classes}">Hi</div>`;

test("apps get the kit's assets and a stylesheet compiled from the version being served", async () => {
  const backings = testDeployBackings();
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore: createDeployStore(backings),
    provider: {
      profile: { managedScaleToZero: false },
      apply: async () => ({ host: "127.0.0.1", port: 9 }),
      destroy: async () => {},
    },
    auditLog: { record() {}, events: async () => [], tail: async () => [] },
    acl: createAclStore(createPostgresGrantStore(testDatabaseUrl())),
    deployDir: mkdtempSync(join(tmpdir(), "app-kit-")),
  });
  const app = createApp({
    deploy,
    acl: createAclStore(createPostgresGrantStore(testDatabaseUrl())),
    directory: createPostgresDirectoryStore(testDatabaseUrl()),
    sessions: createPostgresSessionStore(backings.databaseUrl),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
  } as unknown as Parameters<typeof createApp>[0]);
  const alice = "alice@example.com";
  const published = await app.deploy({
    ownerScopeId: scopeId("personal", alice),
    createdBy: alice,
    entrypoint: "node server.js",
    files: [{ path: "public/index.html", data: page("bg-primary md:grid-cols-3") }],
    name: "kitsite",
  });
  const server = createInsecureTestServer(app, testCore());
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}/d/kitsite`;
  const get = (path: string, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { headers: { "x-as-principal": alice, ...headers } });
  try {
    const first = await get("/__qm_kit/v1/app.css");
    assert.equal(first.status, 200);
    const css = await first.text();
    assert.ok(css.includes(".bg-primary") && css.includes("md\\:grid-cols-3"));
    assert.ok(!css.includes(".text-success"));
    const etag = first.headers.get("etag")!;
    assert.equal((await get("/__qm_kit/v1/app.css", { "if-none-match": etag })).status, 304);

    await app.redeploy(published.id, {
      entrypoint: "node server.js",
      files: [{ path: "public/index.html", data: page("text-success") }],
    });
    const next = await get("/nested/route/__qm_kit/v1/app.css");
    assert.notEqual(next.headers.get("etag"), etag);
    assert.ok((await next.text()).includes(".text-success"));

    const lucide = await get("/__qm_kit/v1/lucide.js");
    assert.equal(lucide.status, 200);
    assert.ok((await lucide.text()).includes("createIcons"));
    assert.equal(
      (await get("/__qm_kit/v1/files/geist-latin-wght-normal.woff2")).headers.get("content-type"),
      "font/woff2",
    );
    assert.equal((await get("/__qm_kit/v1/nope.js")).status, 404);
  } finally {
    await new Promise<void>((r) => (server as unknown as Server).close(() => r()));
  }
});
