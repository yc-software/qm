import { channelPair, publicRoom, seedMembers, storeChannels, testMember } from "./support/directory-fixtures.ts";
import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createInsecureTestServer } from "../src/api/server.ts";
import { CONTROL_PLANE_AUD, mintCapabilityToken } from "../src/auth/capability-token.ts";
import { createKeychain } from "../src/credentials/keychain.ts";
import { deriveConnectorKey } from "../src/connectors/connector-client-store.ts";
import { memberBrainId, putMemberBrain } from "../src/memory/registry.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { scopeId, personalScope } from "../src/types.ts";
import { withTenant } from "../src/tenants/context.ts";
import { browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { liveRunClaims, liveRunStore } from "./support/live-run.ts";
import { bill } from "./support/spend-usage.ts";
import { testConfig } from "./support/test-config.ts";
import { testAdvisoryLock, testDatabaseUrl, testMap } from "./support/test-database.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

const SECRET = "owner-role-test-secret".repeat(3);
const ORG = "org:default-org";
const ADMIN_ACTOR = "admin-alice@default-org";
const OWNER_ACTOR = "owner-pat@default-org";

async function start(overrides: Record<string, unknown> = {}) {
  const clock = { at: Date.UTC(2026, 0, 5, 12) };
  const sessions = createPostgresSessionStore(testDatabaseUrl(), { now: () => clock.at });
  const built = buildApp(
    testConfig({
      dataDir: mkdtempSync(join(tmpdir(), "admin-owner-")),
      adminGrants: "admin-alice:org_admin,owner-pat:owner",
      capabilitySecret: SECRET,
      ...overrides,
    }),
  );
  const keychain = createKeychain({
    lock: testAdvisoryLock(),
    creds: testMap(),
    grants: testMap(),
    asks: testMap(),
    key: deriveConnectorKey("admin-owner-keychain"),
  });
  const server = createInsecureTestServer(built.app, {
    ...testCore(built),
    sessions,
    runs: liveRunStore(built.runs),
    keychain,
    capabilitySecret: SECRET,
    ...browserSessionDeps,
    portalIdentitySecret: SECRET,
  });
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  return { base, built, sessions, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const call = (base: string, method: string, path: string, auth: Record<string, string>, body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: { ...auth, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

const req = (base: string, method: string, path: string, actor: string, body?: unknown) =>
  call(base, method, path, { "x-admin-actor": actor }, body);

const agentToken = (actorId: string, scope = scopeId("personal", actorId)) =>
  mintCapabilityToken(
    {
      actorId,
      aud: CONTROL_PLANE_AUD,
      scopeId: scope,
      exp: Date.now() + 60_000,
      ...liveRunClaims(actorId),
    },
    SECRET,
  );

const ownerToken = (scope?: string) => agentToken("owner-pat", scope);

test("an org admin can roll out a feature to a team's current members", async () => {
  const s = await start();
  const org = `/v1/admin/scopes/${encodeURIComponent(ORG)}`;
  const flag = (featureName: string, target: string) =>
    req(s.base, "PUT", `${org}/feature-flags`, ADMIN_ACTOR, { featureName, scopeId: target, on: true });
  const updateTeam = (change: object) => req(s.base, "PUT", `${org}/teams`, ADMIN_ACTOR, { id: "pilot", ...change });
  const eligible = (person: string) =>
    withTenant(tenant.id, () => s.built.featureFlags.enabled("loop_triage", personalScope(person)));
  try {
    assert.equal((await flag("team_scopes", personalScope("rollout-member"))).status, 400);
    assert.equal((await flag("team_scopes", ORG)).status, 200);
    assert.equal((await flag("loop_triage", "team:pilot")).status, 400);
    assert.equal((await updateTeam({ name: "Pilot team", addMembers: ["rollout-member"] })).status, 200);
    const picker = await req(s.base, "GET", "/v1/admin/users?view=team-picker", ADMIN_ACTOR);
    assert.deepEqual(((await picker.json()) as { teams: unknown }).teams, [
      { scopeId: "team:pilot", label: "Pilot team" },
    ]);
    assert.equal((await flag("loop_triage", "team:pilot")).status, 200);
    assert.equal((await flag("inbox_loops", "team:pilot")).status, 400);
    assert.equal((await flag("ui_canvas", "team:pilot")).status, 400);
    assert.equal((await flag("external_app_sharing", "team:pilot")).status, 200);
    await withTenant(tenant.id, async () => {
      assert.equal(await s.built.featureFlags.enabled("external_app_sharing", "team:pilot"), true);
      assert.equal(await s.built.featureFlags.enabled("external_app_sharing", personalScope("rollout-member")), false);
    });
    assert.equal(await eligible("rollout-member"), true);
    assert.equal(await eligible("nonmember"), false);
    assert.equal((await updateTeam({ drop: ["rollout-member"], addMembers: ["nonmember"] })).status, 200);
    assert.equal(await eligible("rollout-member"), false);
    assert.equal(await eligible("nonmember"), true);
    assert.equal((await updateTeam({ remove: true })).status, 200);
    assert.equal((await updateTeam({ addMembers: ["nonmember"] })).status, 200);
    assert.equal(await eligible("nonmember"), false);
  } finally {
    await s.close();
  }
});

test("owner whoami, org management, private-read denial, and privilege-escalation refusal", async () => {
  const s = await start();
  try {
    const who = await req(s.base, "GET", "/v1/admin/whoami", OWNER_ACTOR);
    assert.equal(who.status, 200);
    assert.deepEqual(await who.json(), {
      isAdmin: true,
      role: "owner",
      scopeId: ORG,
      permissions: ["owner"],
    });

    await bill(s.sessions, "dm:bob:secret", "dm", scopeId("personal", "bob"), { costUsd: 1 });
    await s.built.admin.users.record({ id: "rollout-user", source: "invite", at: Date.now() });
    await s.built.admin.users.record({ id: "departed", source: "invite", at: Date.now() });
    await s.built.admin.users.markOffboarded("departed", "owner-pat");
    const picker = await req(s.base, "GET", "/v1/admin/users?view=picker", ADMIN_ACTOR);
    assert.equal(picker.status, 200);
    const { users } = (await picker.json()) as { users: { principalId: string; scopeId: string }[] };
    assert.ok(!users.some((user) => user.principalId === "departed"));
    const target = users.find((user) => user.principalId === "rollout-user");
    assert.equal(target?.scopeId, personalScope("rollout-user"));

    for (const [method, path, body] of [
      ["GET", `/v1/admin/scopes/${encodeURIComponent(ORG)}`, undefined],
      ["PUT", `/v1/admin/scopes/${encodeURIComponent(ORG)}/soul`, { content: "Be concise." }],
      ["POST", `/v1/admin/memory?scope=${encodeURIComponent(ORG)}`, { facts: ["Org fact"] }],
      ["GET", `/v1/admin/memory?scope=${encodeURIComponent(ORG)}`, undefined],
      ["GET", "/v1/admin/users", undefined],
      ["GET", "/v1/admin/spend", undefined],
      ["GET", "/v1/admin/resources", undefined],
      ["GET", "/v1/admin/retention", undefined],
      ["POST", "/v1/admin/grants", { principalId: "co-owner", role: "owner", scopeId: ORG }],
      ["DELETE", `/v1/admin/grants/co-owner?scope=${encodeURIComponent(ORG)}&role=owner`, undefined],
    ] as const) {
      const r = await req(s.base, method, path, OWNER_ACTOR, body);
      assert.equal(r.status, 200, `owner allowed ${method} ${path}: ${await r.text()}`);
    }

    const deniedPaths: Array<[string, string, unknown?]> = [
      [
        "PUT",
        `/v1/admin/scopes/${encodeURIComponent(ORG)}/feature-flags`,
        { featureName: "ui_canvas", scopeId: target?.scopeId, on: true },
      ],
      ["GET", "/v1/admin/users?view=picker"],
      ["GET", "/v1/admin/users?view=team-picker"],
      ["GET", "/v1/admin/sessions?scope=personal:bob"],
      ["GET", "/v1/admin/sessions/dm%3Abob%3Asecret?scope=personal:bob"],
      ["GET", "/v1/admin/sessions/dm%3Abob%3Asecret/llm?scope=personal:bob"],
      ["GET", "/v1/admin/scopes"],
      ["GET", "/v1/admin/scopes/personal:bob"],
      ["PUT", "/v1/admin/scopes/personal:bob/soul", { content: "nope" }],
      ["GET", "/v1/admin/memory?scope=personal:bob"],
      ["POST", "/v1/admin/memory?scope=personal:bob", { facts: ["nope"] }],
      ["GET", "/v1/admin/memory/scopes"],
      ["GET", "/v1/admin/files?scope=personal:bob"],
      ["GET", "/v1/admin/crons?scope=personal:bob"],
      ["GET", "/v1/admin/apps?scope=personal:bob"],
      ["GET", "/v1/admin/skills?scope=personal:bob"],
      ["GET", "/v1/admin/skill-packs"],
      ["PUT", "/v1/admin/mcp-servers/crm", { url: "https://tools.example.com/mcp", validate: false }],
      ["GET", "/v1/admin/errors?scope=personal:bob"],
      ["GET", "/v1/admin/audit?scope=personal:bob"],
      ["GET", "/v1/admin/egress?scope=personal:bob"],
      ["GET", "/v1/admin/keychain"],
      ["GET", "/v1/admin/users/bob"],
      ["POST", "/v1/admin/users/bob/reset", {}],
      ["PUT", "/v1/admin/users/bob/onboarding", { state: "done" }],
      ["GET", "/v1/admin/slack-mirror?scope=org:default-org"],
      ["PUT", "/v1/admin/slack-installation", { botToken: "xoxb-other-team", appToken: "xapp-1-other-team" }],
      ["POST", "/v1/admin/slack-installation/start", { step: "install" }],
      ["POST", "/v1/admin/slack-installation/create", { name: "Other workspace" }],
      ["GET", "/v1/admin/ambient-judgments?scope=org:default-org"],
      ["GET", "/v1/admin/ack-emoji-picks?scope=org:default-org"],
      ["GET", "/v1/admin/security/flags"],
      ["GET", "/v1/admin/sandboxes/personal:bob"],
      ["GET", "/v1/admin/principal-links"],
      ["POST", "/v1/admin/impersonate", { target: "bob" }],
      ["POST", "/v1/admin/grants", { principalId: "owner-pat", role: "org_admin", scopeId: ORG }],
      ["DELETE", `/v1/admin/grants/admin-alice?scope=${encodeURIComponent(ORG)}&role=org_admin`],
      [
        "POST",
        "/v1/admin/external-users",
        { email: "ext@partner.example", role: "org_admin", expiresAt: Date.now() + 86_400_000 },
      ],
    ];
    for (const [method, path, body] of deniedPaths) {
      const r = await req(s.base, method, path, OWNER_ACTOR, body);
      assert.equal(r.status, 403, `owner denied ${method} ${path}`);
    }
    const discord = "/v1/admin/discord-tenant";
    const headers = { "x-agent-capability": await agentToken("admin-alice") };
    for (const method of ["GET", "PUT", "DELETE"]) {
      assert.equal((await req(s.base, method, discord, OWNER_ACTOR)).status, 403);
      const denied = await call(s.base, method, discord, headers);
      assert.equal(denied.status, 403);
      assert.match(await denied.text(), /identity links are portal-only/);
    }
    for (const [method, binding] of [
      ["PUT", "teams"],
      ["DELETE", "teams"],
      ["POST", "slack-installation/create"],
      ["PUT", "slack-installation"],
      ["DELETE", "slack-installation"],
      ["POST", "slack-installation/start"],
    ] as const) {
      const denied = await call(s.base, method, `/v1/admin/${binding}`, headers, {});
      assert.equal(denied.status, 403);
      assert.match(await denied.text(), /portal-only/);
    }
    assert.equal(await s.built.featureFlags.enabled("ui_canvas", personalScope("rollout-user")), false);

    for (const path of [
      "/v1/admin/sessions?scope=personal:bob",
      discord,
      "/v1/admin/scopes",
      "/v1/admin/keychain",
      "/v1/admin/users/bob",
    ]) {
      const r = await req(s.base, "GET", path, ADMIN_ACTOR);
      assert.equal(r.status, 200, `org_admin keeps ${path}`);
    }
  } finally {
    await s.close();
  }
});

test("spend redacts other people's personal cron details for owner while keeping own crons and totals", async () => {
  const s = await start();
  try {
    const bobCron = await s.built.app.createCron({
      ownerScopeId: personalScope("bob"),
      owner: "bob",
      createdBy: "bob",
      schedule: { everyMs: 3_600_000 },
      title: "Bob secret digest",
      action: "private bob prompt",
    });
    const patCron = await s.built.app.createCron({
      ownerScopeId: personalScope("owner-pat"),
      owner: "owner-pat",
      createdBy: "owner-pat",
      schedule: { everyMs: 3_600_000 },
      title: "Pat own digest",
      action: "pat own prompt",
    });
    await bill(s.sessions, `cron:${bobCron.id}:fire:1`, "dm", scopeId("personal", "bob"), { costUsd: 2 });
    await bill(s.sessions, `cron:${patCron.id}:fire:1`, "dm", scopeId("personal", "owner-pat"), { costUsd: 2 });
    const query = "from=2026-01-05&to=2026-01-06";
    const ownerSpend: any = await (await req(s.base, "GET", `/v1/admin/spend?${query}`, OWNER_ACTOR)).json();
    const byId = new Map(ownerSpend.crons.map((c: any) => [c.cronId, c]));
    assert.equal(ownerSpend.org.costUsd, 4);
    assert.equal((byId.get(bobCron.id) as any).info, null);
    assert.equal((byId.get(patCron.id) as any).info.action, "pat own prompt");

    const ownerCsv = await (
      await req(s.base, "GET", `/v1/admin/spend?${query}&format=csv&breakdown=cron`, OWNER_ACTOR)
    ).text();
    assert.ok(!ownerCsv.includes("Bob secret digest"));
    assert.ok(ownerCsv.includes("Pat own digest"));

    const adminSpend: any = await (await req(s.base, "GET", `/v1/admin/spend?${query}`, ADMIN_ACTOR)).json();
    assert.equal(adminSpend.crons.find((c: any) => c.cronId === bobCron.id).info.action, "private bob prompt");
  } finally {
    await s.close();
  }
});

test("owner agent capability exposes owner self-API catalog and enforces owner route bounds", async () => {
  const s = await start();
  try {
    const headers = { "x-agent-capability": await ownerToken() };
    const apisText = await (await fetch(`${s.base}/v1/apis`, { headers })).text();
    assert.match(apisText, /Admin plane \(org owner\)/);
    assert.ok(apisText.includes("/v1/admin/memory-registry"));
    assert.ok(!apisText.includes("/v1/admin/sessions"));
    assert.ok(!apisText.includes("/v1/admin/keychain"));
    assert.equal((await fetch(`${s.base}/v1/admin/users`, { headers })).status, 200);
    assert.equal((await fetch(`${s.base}/v1/admin/sessions?scope=personal:bob`, { headers })).status, 403);
    assert.equal((await fetch(`${s.base}/v1/admin/memory?scope=personal:bob`, { headers })).status, 403);
  } finally {
    await s.close();
  }
});

test("owner manages org memory registry config while member-owned brains stay org_admin-only", async () => {
  const s = await start();
  try {
    const bobId = memberBrainId("bob");
    await s.built.memoryRegistry.update((record) =>
      putMemberBrain(
        record,
        "bob",
        { url: "https://bob.private.example/mcp", clientId: "bob-client", label: "Bob private brain" },
        {
          actor: "bob",
          now: Date.now(),
          overlayIds: s.built.memoryRegistry.overlayIds,
          key: s.built.memoryRegistry.key,
        },
      ),
    );
    await storeChannels(s.built.directory, [publicRoom("C1", "general")], [channelPair("C1", "owner-pat")]);

    const orgBrain = {
      preset: "gbrain-v1",
      url: "https://brain.org.example/mcp",
      clientId: "org-qm",
      label: "Org memory",
    };
    const putBrainRes = await req(s.base, "PUT", "/v1/admin/memory-registry/brains/org-brain", OWNER_ACTOR, orgBrain);
    assert.equal(putBrainRes.status, 200);
    const putBrainText = await putBrainRes.text();
    assert.doesNotMatch(putBrainText, /bob\.private\.example|bob-client|Bob private brain/);

    const putBindRes = await req(s.base, "PUT", "/v1/admin/memory-registry/bindings/org-all", OWNER_ACTOR, {
      brain: "org-brain",
      scope: "personal",
    });
    assert.equal(putBindRes.status, 200);

    const toggleOff = await req(s.base, "PUT", "/v1/admin/memory-registry/member-brains", OWNER_ACTOR, {
      enabled: false,
    });
    assert.equal(toggleOff.status, 200);
    const toggleJson: any = await toggleOff.json();
    assert.equal(toggleJson.memberBrains, false);
    assert.deepEqual(
      toggleJson.brains.map((b: any) => b.id),
      ["org-brain"],
    );
    assert.deepEqual(
      toggleJson.bindings.map((b: any) => b.id),
      ["org-all"],
    );
    assert.ok(toggleJson.disabled.every((d: any) => d.provider !== bobId));

    const ownerView: any = await (await req(s.base, "GET", "/v1/admin/memory-registry", OWNER_ACTOR)).json();
    assert.deepEqual(
      ownerView.brains.map((b: any) => b.id),
      ["org-brain"],
    );
    assert.equal((await req(s.base, "GET", "/v1/admin/memory-registry/brains/org-brain", OWNER_ACTOR)).status, 200);
    assert.equal((await req(s.base, "GET", "/v1/admin/memory-registry/bindings/org-all", OWNER_ACTOR)).status, 200);
    assert.equal((await req(s.base, "GET", `/v1/admin/memory-registry/brains/${bobId}`, OWNER_ACTOR)).status, 404);
    assert.equal((await req(s.base, "GET", `/v1/admin/memory-registry/bindings/${bobId}`, OWNER_ACTOR)).status, 404);

    for (const [method, path, body] of [
      ["PUT", `/v1/admin/memory-registry/brains/${bobId}`, { label: "Nope" }],
      ["DELETE", `/v1/admin/memory-registry/brains/${bobId}`, undefined],
      ["PUT", `/v1/admin/memory-registry/bindings/${bobId}`, { label: "Nope" }],
      ["PUT", "/v1/admin/memory-registry/bindings/hijack", { brain: bobId, scope: personalScope("bob") }],
      ["DELETE", `/v1/admin/memory-registry/bindings/${bobId}`, undefined],
    ] as const) {
      assert.equal((await req(s.base, method, path, OWNER_ACTOR, body)).status, 403, `owner refused ${method} ${path}`);
    }

    const adminView: any = await (await req(s.base, "GET", "/v1/admin/memory-registry", ADMIN_ACTOR)).json();
    assert.deepEqual(adminView.brains.map((b: any) => b.id).sort(), [bobId, "org-brain"].sort());
    assert.equal((await req(s.base, "GET", `/v1/admin/memory-registry/brains/${bobId}`, ADMIN_ACTOR)).status, 200);

    const [dmToken, channelToken] = [await ownerToken(), await ownerToken(scopeId("channel", "C1"))];
    const agentCall = (token: string, method: string, path: string, body?: unknown) =>
      call(s.base, method, path, { "x-agent-capability": token }, body);

    assert.equal((await agentCall(channelToken, "GET", "/v1/admin/memory-registry")).status, 403);
    assert.equal((await agentCall(dmToken, "GET", "/v1/admin/memory-registry")).status, 200);
    assert.equal(
      (await agentCall(dmToken, "PUT", "/v1/admin/memory-registry/brains/org-brain", { label: "Org" })).status,
      200,
    );
    assert.equal((await agentCall(dmToken, "DELETE", "/v1/admin/memory-registry/bindings/org-all")).status, 403);
    assert.equal(
      (await agentCall(dmToken, "POST", "/v1/keychain/drops", { memoryBrain: "org-brain", purpose: "connect" })).status,
      200,
    );
    assert.equal(
      (await agentCall(dmToken, "POST", "/v1/keychain/drops", { memoryBrain: bobId, purpose: "nope" })).status,
      403,
    );

    assert.equal((await req(s.base, "DELETE", "/v1/admin/memory-registry/bindings/org-all", OWNER_ACTOR)).status, 200);
    assert.equal((await req(s.base, "DELETE", "/v1/admin/memory-registry/brains/org-brain", OWNER_ACTOR)).status, 200);
    const afterDelete: any = await (await req(s.base, "GET", "/v1/admin/memory-registry", ADMIN_ACTOR)).json();
    assert.deepEqual(
      afterDelete.brains.map((b: any) => b.id),
      [bobId],
    );
  } finally {
    await s.close();
  }
});

test("owner offboards and reactivates members access-only while keeping org_admin, last-owner, and private content protected", async () => {
  const s = await start({ adminGrants: "admin-alice:org_admin,owner-pat:owner,owner-sam:owner" });
  try {
    await seedMembers(s.built.app, [
      testMember("admin-alice", "Alice"),
      testMember("owner-pat", "Pat"),
      testMember("owner-sam", "Sam"),
      testMember("bob@example.com", "Bob"),
    ]);
    const bobCron = await s.built.app.createCron({
      ownerScopeId: personalScope("bob@example.com"),
      owner: "bob@example.com",
      createdBy: "bob@example.com",
      title: "Bob private digest",
      schedule: { everyMs: 3_600_000 },
      action: "private prompt",
    });
    const bobPersona = await s.built.app.personas!.create("bob@example.com", { name: "Bob Persona" });
    assert.equal(bobPersona.status, "ok");
    const brokerSession = await s.built.brokerSessions!.create("bob@example.com", 3600, 7200);
    const bobCookie = browserSessionCookie("bob@example.com");
    assert.equal((await fetch(`${s.base}/api/sessions`, { headers: { cookie: bobCookie } })).status, 200);

    const preview = await req(s.base, "POST", "/v1/admin/users/bob%40example.com/offboard", OWNER_ACTOR, {});
    assert.equal(preview.status, 200);
    const planned: any = await preview.json();
    assert.deepEqual(
      planned.changes.map((c: any) => `${c.kind}:${c.action}`),
      ["principal:deactivate"],
    );
    assert.ok(!JSON.stringify(planned).includes("Bob private digest"));
    assert.ok(!JSON.stringify(planned).includes("Bob Persona"));

    const adminPreview: any = await (
      await req(s.base, "POST", "/v1/admin/users/bob%40example.com/offboard", ADMIN_ACTOR, {})
    ).json();
    assert.ok(adminPreview.changes.some((c: any) => c.kind === "cron" && c.id === bobCron.id));
    assert.ok(adminPreview.changes.some((c: any) => c.kind === "persona" && c.id === bobPersona.value.id));

    const applied = await req(s.base, "POST", "/v1/admin/users/bob%40example.com/offboard", OWNER_ACTOR, {
      apply: true,
    });
    assert.equal(applied.status, 200);
    assert.equal(s.built.identity.classify("bob@example.com").type, "guest");
    assert.equal(await s.built.brokerSessions!.use(brokerSession.token), null);
    assert.equal((await fetch(`${s.base}/api/sessions`, { headers: { cookie: bobCookie } })).status, 401);
    assert.equal((await s.built.app.getCron(bobCron.id))!.enabled, true);
    assert.equal((await s.built.app.personas!.detail("admin-alice", bobPersona.value.id)).status, "not_found");

    assert.equal((await req(s.base, "POST", "/v1/admin/users/bob%40example.com/reactivate", OWNER_ACTOR)).status, 200);
    assert.equal(s.built.identity.classify("bob@example.com").type, "internal");
    assert.equal((await fetch(`${s.base}/api/sessions`, { headers: { cookie: bobCookie } })).status, 200);

    assert.equal(
      (await req(s.base, "POST", "/v1/admin/users/admin-alice/offboard", OWNER_ACTOR, { apply: true })).status,
      403,
    );
    assert.equal((await req(s.base, "POST", "/v1/admin/users/admin-alice/reactivate", OWNER_ACTOR)).status, 403);
    assert.equal(
      (await req(s.base, "POST", "/v1/admin/users/owner-pat/offboard", OWNER_ACTOR, { apply: true })).status,
      400,
    );

    const agentOffboardOwner = await call(
      s.base,
      "POST",
      "/v1/admin/users/owner-sam/offboard",
      { "x-agent-capability": await ownerToken() },
      { apply: true },
    );
    assert.equal(agentOffboardOwner.status, 403);

    const removeSam = await req(s.base, "POST", "/v1/admin/users/owner-sam/offboard", OWNER_ACTOR, { apply: true });
    assert.equal(removeSam.status, 200);
    assert.equal(s.built.identity.classify("owner-sam").type, "guest");
    assert.equal(
      (await s.built.admin.listGrants(tenant)).some((g) => g.principalId === "owner-sam"),
      false,
    );
  } finally {
    await s.close();
  }
});

test("owner cannot offboard the last owner when no org_admin exists", async () => {
  const s = await start({ adminGrants: "owner-pat:owner,owner-pat:developer,owner-sam:owner" });
  try {
    await s.built.identity.deactivate("owner-sam");
    assert.equal(
      (await req(s.base, "POST", "/v1/admin/users/owner-pat/offboard", "owner-pat@default-org", { apply: true }))
        .status,
      400,
    );
    await s.built.identity.reactivate("owner-sam");
    assert.equal(
      (await req(s.base, "POST", "/v1/admin/users/owner-sam/offboard", "owner-pat@default-org", { apply: true }))
        .status,
      200,
    );
    const revokePat = (role: string) =>
      req(
        s.base,
        "DELETE",
        `/v1/admin/grants/owner-pat?scope=${encodeURIComponent(ORG)}&role=${role}`,
        "owner-pat@default-org",
      );
    assert.equal((await revokePat("owner")).status, 400);
    assert.equal((await revokePat("developer")).status, 200);
    assert.equal((await revokePat("owner")).status, 400);
  } finally {
    await s.close();
  }
});

test("only a top-ranked owner can change the Teams connection", async () => {
  const s = await start();
  const path = "/v1/admin/teams";
  const canConnect = async () =>
    ((await (await req(s.base, "GET", path, OWNER_ACTOR)).json()) as { canConnect: boolean }).canConnect;
  try {
    for (const method of ["PUT", "DELETE"]) {
      assert.equal((await call(s.base, method, path, { "x-agent-capability": await ownerToken() }, {})).status, 403);
      assert.equal((await req(s.base, method, path, OWNER_ACTOR, {})).status, 403);
    }
    assert.equal(await canConnect(), false);
    await s.built.identity.deactivate("admin-alice");
    assert.equal(await canConnect(), true);
    assert.equal((await req(s.base, "DELETE", path, OWNER_ACTOR)).status, 200);
  } finally {
    await s.close();
  }
});

test("owner can start the Slack install once no active admin outranks them", async () => {
  const s = await start({ adminGrants: "admin-alice:org_admin,owner-pat:owner,owner-dev:owner,owner-dev:developer" });
  const startInstall = () => req(s.base, "POST", "/v1/admin/slack-installation/start", OWNER_ACTOR, {});
  try {
    assert.equal((await startInstall()).status, 403);
    await s.built.identity.deactivate("admin-alice");
    assert.equal((await startInstall()).status, 403);
    await s.built.identity.deactivate("owner-dev");
    const r = await startInstall();
    assert.deepEqual([r.status, await r.json()], [404, { error: "not_configured" }]);
  } finally {
    await s.close();
  }
});

test("owner promotes and archives own org skills, but cannot touch a member's channel skill", async () => {
  const s = await start();
  try {
    const [pat, bob] = ["owner-pat", "bob@example.com"];
    const make = (principalId: string, homeScope = personalScope(principalId)) =>
      s.built.app.createOwnedSkill({ principalId, homeScope, name: "hb", description: "d", body: "b" }) as Promise<{
        id: string;
      }>;
    const [skill, bobs] = [await make(pat), await make(bob, scopeId("channel", "C9"))];
    const as = (sub: string, method: string, path: string, body: object) =>
      fetch(`${s.base}${path}`, {
        method,
        headers: { cookie: browserSessionCookie(sub), origin: browserSessionDeps.portalUrl },
        body: JSON.stringify(body),
      });
    assert.equal((await as(bob, "POST", `/v1/shares/skill/${skill.id}`, { scope: ORG })).status, 403);
    assert.equal((await as(pat, "POST", `/v1/shares/skill/${bobs.id}`, { scope: ORG })).status, 403);
    assert.equal((await as(pat, "DELETE", `/v1/skills/${bobs.id}`, { principalId: pat })).status, 403);
    assert.equal((await as(pat, "POST", `/v1/shares/skill/${skill.id}`, { scope: ORG })).status, 200);
    const promoted = (await s.built.app.listSkills()).find((row) => row.scopeId === ORG)!;
    assert.equal((await as(pat, "DELETE", `/v1/skills/${promoted.id}`, { principalId: pat })).status, 200);
  } finally {
    await s.close();
  }
});

test("trustedOidcAdminRole=owner provisions trusted-entry and self-serve users as owner", async () => {
  const s = await start({
    trustedOidcAdminIssuer: "https://auth.example",
    trustedOidcAdminRole: "owner",
  });
  try {
    const a = await s.built.admin.provisionTrustedEntry(tenant, "https://auth.example", "user-a");
    const b = await s.built.admin.provisionSelfServe(tenant, "https://auth.example", "user-b", "user-b@example.com");
    assert.equal(a.grant.role, "owner");
    assert.equal(b.grant.role, "owner");
    const status = await s.built.admin.adminStatusOf(tenant, { id: a.grant.principalId, type: "internal" });
    assert.equal(status.role, "owner");
    assert.equal(status.isAdmin, true);
  } finally {
    await s.close();
  }
});
