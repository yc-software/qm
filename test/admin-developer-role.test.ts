import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createInsecureTestServer } from "../src/api/server.ts";
import { CONTROL_PLANE_AUD, mintCapabilityToken } from "../src/auth/capability-token.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { canonicalScopeId, scopeId, type PendingApprovalRecord } from "../src/types.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { liveRunClaims, liveRunStore } from "./support/live-run.ts";
import { bill } from "./support/spend-usage.ts";
import { testConfig } from "./support/test-config.ts";
import { testDatabaseUrl, testMap } from "./support/test-database.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

const SECRET = "developer-role-test-secret".repeat(3);
const ORG = "org:default-org";
const BOB = "personal:bob";
const HOUR = 60 * 60 * 1000;

test("a developer reads one scope's sessions only for an hour after an audited unlock", async () => {
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const built = buildApp(
    testConfig({
      dataDir: mkdtempSync(join(tmpdir(), "admin-developer-")),
      adminGrants: "admin-alice:org_admin,owner-pat:owner,dev-dana:developer",
      capabilitySecret: SECRET,
    }),
  );
  const server = createInsecureTestServer(built.app, {
    ...testCore(built),
    sessions,
    runs: liveRunStore(built.runs),
    approvals: testMap<PendingApprovalRecord>(),
    capabilitySecret: SECRET,
  });
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, actor: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "x-admin-actor": `${actor}@default-org`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return [res.status, ((await res.json()) as { error?: string }).error];
  };
  const dana = (method: string, path: string, body?: unknown) => call(method, path, "dev-dana", body);
  const sessionOf = async (scope: string) => {
    const res = await fetch(`${base}/v1/admin/sessions?scope=${scope}`, {
      headers: { "x-admin-actor": "admin-alice@default-org" },
    });
    return encodeURIComponent(((await res.json()) as { sessions: Array<{ id: string }> }).sessions[0]!.id);
  };
  try {
    await bill(sessions, "dm:bob:secret", "dm", scopeId("personal", "bob"), { costUsd: 1 });
    await bill(sessions, "dm:carol:secret", "dm", scopeId("personal", "carol"), { costUsd: 1 });
    const who = await fetch(`${base}/v1/admin/whoami`, { headers: { "x-admin-actor": "dev-dana@default-org" } });
    assert.deepEqual(await who.json(), {
      isAdmin: true,
      role: "owner",
      scopeId: ORG,
      developer: true,
      permissions: ["owner", "developer"],
    });

    assert.deepEqual(await dana("GET", `/v1/admin/sessions?scope=${BOB}`), [403, "locked"]);
    assert.deepEqual(await dana("GET", `/v1/admin/sessions?scope=${ORG}`), [403, "forbidden"]);
    assert.deepEqual(await dana("POST", "/v1/admin/unlocks", { scope: BOB }), [400, "bad_request"]);
    assert.deepEqual(await dana("POST", "/v1/admin/unlocks", { scope: ORG, reason: "all" }), [400, "bad_request"]);
    assert.deepEqual(await call("POST", "/v1/admin/unlocks", "owner-pat", { scope: BOB, reason: "curious" }), [
      403,
      "forbidden",
    ]);
    assert.deepEqual(
      await dana("POST", "/v1/admin/grants", { principalId: "dev-dana", role: "org_admin", scopeId: ORG }),
      [403, "grant_failed"],
    );
    assert.deepEqual(
      await call("POST", "/v1/admin/grants", "owner-pat", {
        principalId: "owner-pat",
        role: "developer",
        scopeId: ORG,
      }),
      [403, "grant_failed"],
    );

    const agent = async (actorId: string) => ({
      "content-type": "application/json",
      "x-agent-capability": await mintCapabilityToken(
        {
          actorId,
          aud: CONTROL_PLANE_AUD,
          scopeId: scopeId("personal", actorId),
          exp: Date.now() + 60_000,
          ...liveRunClaims(actorId),
          sessionId: "dm:live",
        },
        SECRET,
      ),
    });
    const lists = async (actorId: string) =>
      (await (await fetch(`${base}/v1/apis?q=unlock`, { headers: await agent(actorId) })).text()).includes("/unlocks");
    assert.deepEqual([await lists("dev-dana"), await lists("owner-pat")], [true, false]);
    const viaAgent = await fetch(`${base}/v1/admin/unlocks`, {
      method: "POST",
      headers: await agent("dev-dana"),
      body: JSON.stringify({ scope: BOB, reason: "stuck cron" }),
    });
    assert.deepEqual(
      [viaAgent.status, ((await viaAgent.json()) as { error: string }).error],
      [202, "approval_required"],
    );
    assert.deepEqual(await dana("GET", `/v1/admin/sessions?scope=${BOB}`), [403, "locked"]);

    assert.deepEqual(await dana("POST", "/v1/admin/unlocks", { scope: BOB, reason: "stuck cron" }), [200, undefined]);
    assert.deepEqual(await dana("GET", `/v1/admin/sessions?scope=${BOB}`), [200, undefined]);
    const [bobs, carols] = [await sessionOf(BOB), await sessionOf("personal:carol")];
    assert.deepEqual(await dana("GET", `/v1/admin/sessions/${bobs}?scope=${BOB}`), [200, undefined]);
    assert.deepEqual(await dana("GET", `/v1/admin/sessions/${bobs}/llm?scope=${BOB}`), [200, undefined]);
    assert.deepEqual(await dana("GET", `/v1/admin/sessions/${carols}?scope=${BOB}`), [403, "forbidden"]);
    assert.deepEqual(await dana("GET", "/v1/admin/sessions?scope=personal:carol"), [403, "locked"]);
    assert.deepEqual(await dana("GET", `/v1/admin/files?scope=${BOB}`), [403, "forbidden"]);
    assert.deepEqual(await call("GET", `/v1/admin/sessions?scope=${BOB}`, "owner-pat"), [403, "forbidden"]);

    const audit = await fetch(`${base}/v1/admin/audit?scope=${BOB}&action=sessions.unlock`, {
      headers: { "x-admin-actor": "admin-alice@default-org" },
    });
    const { events } = (await audit.json()) as { events: Array<Record<string, unknown>> };
    assert.deepEqual(
      events.map((e) => [e.principalId, e.detail]),
      [["dev-dana", "stuck cron"]],
    );

    await built.auditLog.recordOnce!(tenant, "stale-unlock", {
      at: Date.now() - HOUR - 1000,
      principalId: "dev-dana",
      action: "sessions.unlock",
      resource: "sessions",
      scopeLabel: canonicalScopeId("personal:carol"),
    });
    assert.deepEqual(await dana("GET", "/v1/admin/sessions?scope=personal:carol"), [403, "locked"]);

    const revoke = (who: string, role: string) =>
      call("DELETE", `/v1/admin/grants/${who}?scope=${encodeURIComponent(ORG)}&role=${role}`, "admin-alice");
    assert.deepEqual(await revoke("owner-pat", "developer"), [200, undefined]);
    assert.deepEqual(await call("GET", "/v1/admin/users", "owner-pat"), [200, undefined]);
    assert.deepEqual(await revoke("dev-dana", "owner"), [200, undefined]);
    assert.deepEqual(await dana("GET", `/v1/admin/sessions?scope=${BOB}`), [403, "forbidden"]);
    const revokes = await fetch(`${base}/v1/admin/audit?scope=${encodeURIComponent(ORG)}&action=grant.revoke`, {
      headers: { "x-admin-actor": "admin-alice@default-org" },
    });
    assert.deepEqual(
      ((await revokes.json()) as { events: Array<{ resource: string }> }).events.map((e) => e.resource),
      ["dev-dana/developer"],
    );
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
