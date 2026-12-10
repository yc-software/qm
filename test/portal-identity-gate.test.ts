import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Core } from "../src/wiring.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { createServer, createInsecureTestServer } from "../src/api/server.ts";
import { mintSignedPayload } from "../src/auth/signed-token.ts";
import { testConfig } from "./support/test-config.ts";
import { scopeId, personalScope } from "../src/types.ts";
import { signedHeaders } from "../plugins/chassis/src/core-client.ts";
import { authBrokerRoutes } from "../src/api/routes/auth-broker.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testTenant } from "./support/test-tenant.ts";

const SOURCE = "shared-source-auth-secret-for-tests-0001";
const CAP = "core-only-capability-secret-for-tests-01";
const PID = "portal-only-identity-secret-for-tests-01";

describe("user-scoped routes require a portal-verified actor when enforcement is on", () => {
  let server: Server;
  let base: string;
  let built: Core;

  const token = async (p: string, secret = PID) => mintSignedPayload({ p, exp: Date.now() + 60_000 }, secret);

  before(async () => {
    built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "pid-gate-")) }));
    server = createInsecureTestServer(built.app, {
      ...testCore(built),
      capabilitySecret: CAP,
      portalIdentitySecret: PID,
      requireSignedPortalIdentity: true,
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const get = (headers: Record<string, string> = {}) => fetch(`${base}/v1/sessions/nope?viewer=U1`, { headers });

  it("passes the gate when a valid portal identity matches the requested viewer", async () => {
    const alice = { "x-portal-identity": await token("U1") };
    assert.equal((await get(alice)).status, 404);
    const hit = (path: string, headers: Record<string, string>, body?: object) =>
      fetch(`${base}${path}`, {
        method: body ? "POST" : "GET",
        headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    assert.equal((await hit("/v1/keychain/drops/missing/form", { "x-drop-owner": "U1" })).status, 401);
    assert.equal((await hit("/v1/keychain/drops/missing", { "x-drop-owner": "U1" }, { secret: "x" })).status, 401);
    assert.equal((await hit("/v1/connectors/oauth/consent/redeem/missing", { "x-consent-clicker": "U1" })).status, 401);
    assert.equal((await hit("/v1/connectors/oauth/google/callback?code=c&state=forged", {})).status, 401);
    assert.equal((await hit("/v1/connectors/oauth/google/callback?code=c&state=forged", alice)).status, 400);
    assert.equal((await hit("/v1/keychain/drops/missing/form", alice)).status, 404);
    assert.equal((await hit("/v1/keychain/drops/missing", alice, { secret: "x" })).status, 404);
    const { dropId } = await built.secretDrops.mint({ ownerId: "U2", service: "s", purpose: "p", requestedBy: "U2" });
    assert.equal((await hit(`/v1/keychain/drops/${dropId}/form`, { ...alice, "x-drop-owner": "U2" })).status, 403);
    assert.equal(
      (await hit(`/v1/keychain/drops/${dropId}`, { ...alice, "x-drop-owner": "U2" }, { secret: "x" })).status,
      403,
    );
    const consent = await hit("/v1/connectors/oauth/consent/redeem/missing", { ...alice, "x-consent-clicker": "U1" });
    assert.deepEqual(
      { status: consent.status, body: await consent.json() },
      { status: 200, body: { status: "invalid" } },
    );
    const { linkId } = await built.consentLinks.mint({
      principalId: "U2",
      provider: "google",
      accountType: "default",
      redirectUri: "http://callback.test/cb",
    });
    const spoofed = await hit(`/v1/connectors/oauth/consent/redeem/${linkId}`, { ...alice, "x-consent-clicker": "U2" });
    assert.equal(((await spoofed.json()) as { status: string }).status, "wrong_recipient");
  });

  it("rejects (401) when no portal identity is forwarded", async () => {
    assert.equal((await get()).status, 401);
  });

  it("rejects (403) when the portal identity names a different user than the viewer", async () => {
    assert.equal((await get({ "x-portal-identity": await token("U2") })).status, 403);
  });

  it("rejects (401) a portal identity forged with the source-auth secret (what a surface holds)", async () => {
    assert.equal((await get({ "x-portal-identity": await token("U1", SOURCE) })).status, 401);
  });

  it("refuses an impersonated portal identity on every signed route and audits the admin and the target", async () => {
    const hit = async (route: string, imp: string) => {
      const [method, path] = route.split(" ") as [string, string];
      const identity = await mintSignedPayload({ p: "U1", imp, exp: Date.now() + 60_000 }, PID);
      const url = `${base}${path.replace(/:\w+/, "google")}`;
      return (await fetch(url, { method, headers: { "x-portal-identity": identity } })).status;
    };
    const routes = [
      "GET /v1/connectors/oauth/:provider/start",
      "GET /v1/connectors/oauth/consent/redeem/:linkId",
      "GET /v1/connectors/oauth/:provider/callback",
      "GET /v1/keychain/drops/:id/form",
      "POST /v1/keychain/drops/:id",
    ];
    for (const route of routes) assert.equal(await hit(route, "admin-alice"), 403, route);
    const org = scopeId("org", "default-org");
    await built.admin.revokeGrant(testTenant, { id: "admin-alice", type: "internal" }, "admin-bob", org, "org_admin");
    assert.equal(await hit(routes[1]!, "admin-bob"), 403);
    const rows = await built.auditLog.tail(testTenant, { limit: 9, action: "impersonate.denied" });
    assert.deepEqual(rows.map((row) => [row.impersonatedBy, row.principalId, row.resource, row.detail]).reverse(), [
      ...routes.map((route) => ["admin-alice", "U1", route, "impersonating"]),
      ["admin-bob", "U1", routes[1], "not_admin"],
    ]);
  });

  it("run event streams require a verified actor and preserve run visibility", async () => {
    const actor = { id: "internal:U1", type: "internal" as const };
    const { run } = await built.runs.enqueue({
      sessionId: "identity-gate-run",
      request: {
        actor,
        conversation: { kind: "dm", threadRef: "identity-gate-run", audience: [actor] },
        origin: { kind: "direct" },
        text: "test request",
      },
    });
    const claimed = await built.runs.claimById(run.id, "identity-gate-worker", 60_000);
    assert.ok(claimed?.leaseToken);
    await built.runs.complete(run.id, claimed.leaseToken, { status: "ok", reply: "owner-only result" });
    const strictServer = createServer(built.app, {
      ...testCore(built),
      replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
      signingSecret: SOURCE,
      capabilitySecret: CAP,
      portalIdentitySecret: PID,
      production: true,
    });
    await new Promise<void>((resolve) => strictServer.listen(0, "127.0.0.1", resolve));
    const strictBase = `http://127.0.0.1:${(strictServer.address() as AddressInfo).port}`;
    const read = (identity?: string) => {
      const path = `/v1/runs/${run.id}/events?nonce=${crypto.randomUUID()}`;
      return fetch(`${strictBase}${path}`, {
        headers: {
          ...signedHeaders(SOURCE, "GET", path, ""),
          ...(identity ? { "x-portal-identity": identity } : {}),
        },
        signal: AbortSignal.timeout(5_000),
      });
    };
    try {
      assert.equal((await read()).status, 401);
      assert.equal((await read(await token(actor.id, SOURCE))).status, 401);
      assert.equal((await read(await token("internal:U2"))).status, 404);
      const response = await read(await token(actor.id));
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
      const body = await response.text();
      assert.match(body, /owner-only result/);
      assert.match(body, /RUN_FINISHED/);
    } finally {
      strictServer.closeAllConnections();
      await new Promise<void>((resolve) => strictServer.close(() => resolve()));
    }
  });

  it("production implies signed identity on the raw app proxy", async () => {
    const prodServer = createInsecureTestServer(built.app, {
      ...testCore(built),
      production: true,
      portalIdentitySecret: PID,
    });
    await new Promise<void>((resolve) => prodServer.listen(0, resolve));
    try {
      const prodBase = `http://localhost:${(prodServer.address() as AddressInfo).port}`;
      assert.equal((await fetch(`${prodBase}/d/missing/`)).status, 403);
    } finally {
      await new Promise<void>((resolve) => prodServer.close(() => resolve()));
    }
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  it("per-user reads bind their caller-named identity field to the portal actor", async () => {
    const alice = await token("U1");
    for (const path of [
      "/v1/memory?principalId=",
      "/v1/spend?principalId=",
      "/v1/contexts/personal%3AU1/ambient-policy?principalId=",
      "/v1/sessions/s1/background?viewer=",
      "/v1/shared-sessions/token?viewer=",
      "/v1/shared-sessions/token/files/file?viewer=",
      "/v1/sessions/s1/background/p1/output?viewer=",
    ]) {
      assert.equal((await fetch(`${base}${path}U1`)).status, 401, `${path} without an identity`);
      assert.equal(
        (await fetch(`${base}${path}U2`, { headers: { "x-portal-identity": alice } })).status,
        403,
        `${path} naming another principal`,
      );
      const mine = await fetch(`${base}${path}U1`, { headers: { "x-portal-identity": alice } });
      assert.ok(mine.status !== 401 && mine.status !== 403, `${path} as myself should reach the handler`);
    }
  });

  it("session sharing mutations bind the portal actor", async () => {
    for (const method of ["POST"]) {
      for (const headers of [{}, { "x-portal-identity": await token("U1") }]) {
        const response = await fetch(`${base}/v1/sessions/s1/share`, {
          method,
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ principalId: "U2" }),
        });
        assert.equal(response.status, "x-portal-identity" in headers ? 403 : 401);
      }
    }
  });

  it("memory edits bind their body principalId to the portal actor", async () => {
    const patch = (headers: Record<string, string>) =>
      fetch(`${base}/v1/memory`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ principalId: "U2", facts: [{ id: "1", text: "x" }] }),
      });
    assert.equal((await patch({})).status, 401);
    const r = await patch({ "x-portal-identity": await token("U1") });
    assert.equal(r.status, 403, "editing another person's memory must not pass on a bare valid actor");
  });

  it("directory resolve requires a portal actor even though it names no identity field", async () => {
    assert.equal((await fetch(`${base}/v1/directory/resolve?q=alice`)).status, 401);
    const r = await fetch(`${base}/v1/directory/resolve?q=alice`, {
      headers: { "x-portal-identity": await token("U1") },
    });
    assert.ok(r.status !== 401, "a verified actor may resolve names");
  });

  it("a user-scoped write (skills) rejects a body principalId that doesn't match the portal identity", async () => {
    const r = await post(
      "/v1/skills",
      { principalId: "U2", name: "x", body: "y" },
      { "x-portal-identity": await token("U1") },
    );
    assert.equal(r.status, 403);
  });

  it("direct cron reads and mutations require the portal actor as principalId", async () => {
    const cron = await built.app.createCron({
      ownerScopeId: personalScope("U1"),
      owner: "U1",
      createdBy: "U1",
      schedule: { everyMs: 60_000 },
      action: "private task",
    });
    const path = `/v1/crons/${encodeURIComponent(cron.id)}`;
    const alice = await token("U1");
    for (const [method, suffix] of [
      ["GET", ""],
      ["PATCH", ""],
      ["DELETE", ""],
    ] as const) {
      const init = {
        method,
        headers: { "content-type": "application/json", "x-portal-identity": alice },
        ...(method === "PATCH" ? { body: JSON.stringify({ title: "changed" }) } : {}),
      };
      assert.equal((await fetch(`${base}${path}${suffix}`, init)).status, 403, `${method} without principalId`);
      assert.equal(
        (await fetch(`${base}${path}?principalId=U2`, init)).status,
        403,
        `${method} with another principalId`,
      );
    }
    assert.equal(
      (await fetch(`${base}${path}?principalId=U1`, { headers: { "x-portal-identity": alice } })).status,
      200,
    );
    assert.equal(
      (
        await fetch(`${base}${path}?principalId=U1`, {
          method: "PATCH",
          headers: { "content-type": "application/json", "x-portal-identity": alice },
          body: JSON.stringify({ schedule: { everyMs: 1 } }),
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${base}${path}?principalId=U1`, {
          method: "PATCH",
          headers: { "content-type": "application/json", "x-portal-identity": alice },
          body: JSON.stringify({ title: "mine" }),
        })
      ).status,
      200,
    );
    assert.equal(
      (await fetch(`${base}${path}?principalId=U1`, { method: "DELETE", headers: { "x-portal-identity": alice } }))
        .status,
      200,
    );
  });

  it("binds webhook, app, and approval routes to the verified actor", async () => {
    const alice = await token("U1");
    const aliceHeaders = { "content-type": "application/json", "x-portal-identity": alice };
    const webhook = await built.app.createWebhook({
      ownerScopeId: personalScope("U2"),
      owner: "U2",
      createdBy: "U2",
      action: "private webhook",
      verification: { scheme: "hmac-sha256", secret: "webhook-secret" },
    });
    assert.equal((await fetch(`${base}/v1/webhooks?viewer=U2`, { headers: aliceHeaders })).status, 403);
    assert.deepEqual(
      (
        (await (await fetch(`${base}/v1/webhooks?viewer=U1`, { headers: aliceHeaders })).json()) as {
          webhooks: unknown[];
        }
      ).webhooks,
      [],
    );
    assert.equal(
      (
        await fetch(`${base}/v1/webhooks/${webhook.id}/disable?principalId=U1`, {
          method: "POST",
          headers: aliceHeaders,
        })
      ).status,
      404,
    );

    const publishedApp = {
      id: "deployment-u2",
      ownerScopeId: scopeId("personal", "U2"),
      createdBy: "U2",
      currentVersion: 1,
      status: "running" as const,
      endpoint: null,
      versions: [{ version: 1, createdAt: Date.now(), entrypoint: "node app.js", snapshotDir: "" }],
    };
    built.app.getApp = async (id) => (id === publishedApp.id ? publishedApp : null);
    built.app.listAppsForViewer = async () => [];
    built.app.canManageApp = async (_id, caller) => caller.actorId === "U2";
    assert.equal((await fetch(`${base}/v1/apps?principalId=U2`, { headers: aliceHeaders })).status, 403);
    for (const [suffix, body] of [
      ["name", { name: "stolen" }],
      ["display-name", { displayName: "Stolen" }],
      ["icon", { icon: { kind: "emoji", value: "🏴" } }],
      ["archive", {}],
      ["rollback", { version: 1 }],
      ["redeploy", { entrypoint: "node app.js", files: [] }],
    ] as const) {
      const response = await fetch(`${base}/v1/apps/${publishedApp.id}/${suffix}`, {
        method: "POST",
        headers: aliceHeaders,
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 403, `app ${suffix}`);
    }

    await built.config.setCommandPolicy(scopeId("org", "default-org"), {
      mode: "denylist",
      rules: [{ pattern: "printf", decision: "require_approval" }],
    });
    const pending = await built.app.turn({
      surface: "web",
      actor: { externalId: "U2" },
      conversation: { kind: "dm", threadRef: "web:U2:private" },
      text: "!run printf private",
    });
    assert.equal(pending.status, "pending_approval");
    const requestId = pending.pendingApprovals![0]!.requestId;
    assert.equal((await fetch(`${base}/v1/approvals/${requestId}`, { headers: aliceHeaders })).status, 404);
    const pendingBody = (await (
      await fetch(`${base}/v1/approvals/pending?threadRef=${encodeURIComponent("web:U2:private")}`, {
        headers: aliceHeaders,
      })
    ).json()) as { pending: unknown };
    assert.equal(pendingBody.pending, null);
  });

  it("binds the caller-named principalId of every person-scoped route to the portal actor", async () => {
    const alice = await token("U1");
    const outcome = async (method: string, path: string, body?: Record<string, unknown>, identity?: string) => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { "content-type": "application/json", ...(identity ? { "x-portal-identity": identity } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const text = await response.text();
      if (response.status === 401) return "unauthorized";
      if (response.status === 403 && text.includes("portal identity does not match the requested actor"))
        return "mismatch";
      return "handler";
    };
    const queryRoutes: [string, string][] = [
      ["GET", "/v1/ui-state?key=sidebar"],
      ["GET", "/v1/directory/channels?q=gen"],
      ["GET", "/v1/runtime-config?scopeId=personal:U1"],
      ["GET", "/v1/channel-header-pin?scopeId=personal:U1"],
      ["GET", "/v1/ui/canvases/s1"],
      ["POST", "/v1/webhooks/w1/enable"],
      ["POST", "/v1/loops/l1/triage/preview"],
      ["GET", "/v1/loops/l1/items/i1/image"],
      ["GET", "/v1/apps/d1"],
    ];
    for (const [method, path] of queryRoutes) {
      const sep = path.includes("?") ? "&" : "?";
      const body = method === "GET" ? undefined : {};
      assert.deepEqual(
        [
          await outcome(method, `${path}${sep}principalId=U1`, body),
          await outcome(method, `${path}${sep}principalId=U2`, body, alice),
          await outcome(method, path, body, alice),
          await outcome(method, `${path}${sep}principalId=U1`, body, alice),
        ],
        ["unauthorized", "mismatch", "mismatch", "handler"],
        `${method} ${path}: no identity, another principal, no principalId, myself`,
      );
    }
    const bodyRoutes: [string, string, Record<string, unknown>][] = [
      ["PUT", "/v1/ui-state", { key: "sidebar", value: 1 }],
      ["PUT", "/v1/contexts/channel%3AC1/ambient-policy", { orders: "" }],
      ["PUT", "/v1/runtime-config", { scopeId: personalScope("U1"), inherit: true }],
      ["PUT", "/v1/channel-header-pin", { scopeId: personalScope("U1"), on: true }],
      ["POST", "/v1/ui/canvases/s1", { pinned: true }],
      ["POST", "/v1/ui/observe/c1/result", { snapshot: {} }],
      ["POST", "/v1/suggested-activities", {}],
      ["POST", "/v1/suggested-activities/dismiss", { id: "a1" }],
      ["POST", "/v1/keychain/approvals/k1", { decision: "deny" }],
    ];
    for (const [method, path, body] of bodyRoutes) {
      assert.deepEqual(
        [
          await outcome(method, path, { ...body, principalId: "U1" }),
          await outcome(method, path, { ...body, principalId: "U2" }, alice),
          await outcome(method, path, body, alice),
          await outcome(method, path, { ...body, principalId: "U1" }, alice),
        ],
        ["unauthorized", "mismatch", "mismatch", "handler"],
        `${method} ${path}: no identity, another principal, no principalId, myself`,
      );
    }
    for (const path of ["/v1/custom-emoji", "/v1/suggested-activities"]) {
      assert.deepEqual(
        [await outcome("GET", path), await outcome("GET", path, undefined, alice)],
        ["unauthorized", "handler"],
        path,
      );
    }
  });

  it("app, cron and webhook handlers refuse a missing principal even without enforced identity", async () => {
    const open = createInsecureTestServer(built.app, testCore(built));
    await new Promise<void>((resolve) => open.listen(0, resolve));
    try {
      const openBase = `http://localhost:${(open.address() as AddressInfo).port}`;
      const cron = await built.app.createCron({
        ownerScopeId: personalScope("U1"),
        owner: "U1",
        createdBy: "U1",
        schedule: { everyMs: 60_000 },
        action: "private task",
      });
      const webhook = await built.app.createWebhook({
        ownerScopeId: personalScope("U1"),
        owner: "U1",
        createdBy: "U1",
        action: "private webhook",
        verification: { scheme: "hmac-sha256", secret: "webhook-secret" },
      });
      for (const [method, path, status] of [
        ["GET", "/v1/apps", 400],
        ["GET", "/v1/apps/d1", 400],
        ["GET", "/v1/crons", 400],
        ["GET", `/v1/crons/${encodeURIComponent(cron.id)}`, 404],
        ["DELETE", `/v1/crons/${encodeURIComponent(cron.id)}`, 404],
        ["GET", "/v1/webhooks", 400],
        ["POST", `/v1/webhooks/${webhook.id}/enable`, 404],
      ] as const) {
        assert.equal((await fetch(`${openBase}${path}`, { method })).status, status, `${method} ${path}`);
      }
      assert.ok(await built.app.getCron(cron.id), "the cron survives an unattributed delete");
    } finally {
      await new Promise<void>((resolve) => open.close(() => resolve()));
    }
  });

  it("a web turn whose body actor doesn't match the portal identity is rejected", async () => {
    const r = await post(
      "/v1/turns",
      { surface: "web", text: "hi", actor: { externalId: "U2" }, conversation: { kind: "dm", threadRef: "t" } },
      { "x-portal-identity": await token("U1") },
    );
    assert.equal(r.status, 403);
  });

  it("a web turn is gated whichever way its path is spelled", async () => {
    const turn = {
      surface: "web",
      text: "hi",
      actor: { externalId: "U2" },
      conversation: { kind: "dm", threadRef: "t" },
    };
    const identity = { "x-portal-identity": await token("U1") };
    assert.equal((await post("/v1/turns", turn, identity)).status, 403);
    assert.equal((await post("/v1/%74urns", turn, identity)).status, 404);
    assert.equal((await post("/v1/%74urns", turn)).status, 404);
  });

  it("a slack turn carries no portal identity and is not gated (different trust authority)", async () => {
    const r = await post("/v1/turns", {
      surface: "slack",
      text: "hi",
      actor: { externalId: "U9" },
      conversation: { kind: "dm", threadRef: "t" },
    });
    assert.notEqual(r.status, 401);
    assert.notEqual(r.status, 403);
  });

  it("an admin route with no portal identity is rejected (x-admin-actor alone no longer suffices)", async () => {
    assert.equal(
      (await fetch(`${base}/v1/admin/whoami`, { headers: { "x-admin-actor": "U1@default-org" } })).status,
      401,
    );
  });
});

describe("service-to-service writes are classified", () => {
  it("every auth-broker source write declares its actor, so production gating cannot demand a portal identity from a plugin", () => {
    const undeclared = authBrokerRoutes
      .filter((route) => "path" in route && route.auth === "source" && route.method !== "GET" && !route.actor)
      .map((route) => `${(route as { method: string }).method} ${(route as { path: string }).path}`);
    assert.deepEqual(
      undeclared,
      [],
      'a write defaults to requiring a portal identity under REQUIRE_SIGNED_PORTAL_IDENTITY; declare actor: "system" or "person" on the route',
    );
  });
});
