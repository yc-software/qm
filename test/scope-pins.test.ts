import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import pg from "pg";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { testMigratedDatabaseUrl } from "./support/test-database.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { createInsecureTestServer } from "../src/api/server.ts";
import type { CapabilityClaims } from "../src/auth/capability-token.ts";
import { withTenant, withoutTenant } from "../src/tenants/context.ts";
import { foundingUserId } from "../src/directory/person-refs.ts";
import { orgId } from "../src/config.ts";
import { scopeId, type ScopeId } from "../src/types.ts";
import { sharedChatScope } from "../src/sessions/shared-chat.ts";
import { sessionTools } from "../src/agent/agent-tools/sessions.ts";
import { ownerUrl, testTenant } from "./support/test-tenant.ts";

const ALICE = "alice@acme.com";
const BOB = "bob@acme.com";
const CAROL = "carol@acme.com";

function setup(overrides: Parameters<typeof buildApp>[1] = {}) {
  const built = buildApp(
    testConfig({
      dataDir: mkdtempSync(join(tmpdir(), "scope-pins-")),
      signingSecret: "test-secret",
      apiBaseUrl: "https://core.example.com",
    }),
    overrides,
  );
  let seq = 0;
  const createWebChat = async (owner: string, title: string, scope?: ScopeId) => {
    const s = await built.sessions.getOrCreateByThread(
      `web:${owner}:${++seq}`,
      scope?.startsWith("group:") ? "group" : "dm",
      scope ?? scopeId("personal", owner),
      undefined,
      "web",
    );
    await built.sessions.updateTitle(s.id, title);
    await built.sessions.addParticipant(s.id, owner);
    return s;
  };
  return { built, createWebChat };
}

test("migration 0028 backfills personal pins canonically, retains participants.pinned for blue-green drain, enforces scope CHECK, cascades delete, and isolates tenants via RLS", async () => {
  const url = testMigratedDatabaseUrl();
  const ownerDb = createPgPool(ownerUrl(url).toString());
  const db = createPgPool(url);
  const tenantA = "00000000-0000-4000-8000-0000000000a1";
  const tenantB = "00000000-0000-4000-8000-0000000000b2";
  try {
    await withoutTenant(() =>
      ownerDb.q("INSERT INTO tenants(id) VALUES ($1), ($2) ON CONFLICT (id) DO NOTHING", [tenantA, tenantB]),
    );
    await withTenant(tenantA, async (tA) => {
      const qA = db.forTenant(tA);
      const now = Date.now();
      await qA.q(
        `INSERT INTO sessions(tenant_id, id, type, scope_id, thread_ref, title, created_at, last_activity)
         VALUES ($1, 's-1', 'dm', 'personal:u-1', 'web:s-1', 'Pinned A', $2, $2)`,
        [tA.id, now],
      );
      await qA.q(
        `INSERT INTO participants(tenant_id, session_id, principal_id, pinned)
         VALUES ($1, 's-1', 'ALICE@ACME.COM', true)`,
        [tA.id],
      );
      const migrationSql = readFileSync("db/migrations/0028-pinned-sessions.sql", "utf8");
      await withoutTenant(() => ownerDb.q(migrationSql));
      await withoutTenant(() => ownerDb.q(migrationSql));
      const backfilled = await qA.q("SELECT scope_id, session_id FROM pinned_sessions WHERE tenant_id = $1", [tA.id]);
      assert.deepEqual(backfilled, [{ scope_id: `personal:${foundingUserId(ALICE)}`, session_id: "s-1" }]);

      await assert.rejects(
        () =>
          qA.q(
            "INSERT INTO pinned_sessions(tenant_id, scope_id, session_id, pinned_by) VALUES ($1, 'bogus:123', 's-1', 'alice')",
            [tA.id],
          ),
        /pinned_sessions_scope_id_check/,
      );
    });

    await withTenant(tenantB, async (tB) => {
      const visibleToB = await db.forTenant(tB).q("SELECT session_id FROM pinned_sessions");
      assert.deepEqual(visibleToB, []);
    });

    await withTenant(tenantA, async (tA) => {
      await db.forTenant(tA).q("DELETE FROM sessions WHERE tenant_id = $1 AND id = 's-1'", [tA.id]);
      const afterCascade = await db
        .forTenant(tA)
        .q("SELECT session_id FROM pinned_sessions WHERE tenant_id = $1", [tA.id]);
      assert.deepEqual(afterCascade, []);
    });
  } finally {
    await db.close();
    await ownerDb.close();
  }
});

test("personal pins unify updateParticipantView, scope-pins API, sidebar pagination, and unshare cleanup", async () => {
  const { built, createWebChat } = setup();
  const s1 = await createWebChat(ALICE, "Alpha");
  const s2 = await createWebChat(ALICE, "Beta");

  assert.equal((await built.app.updateSession(s1.id, { actorId: ALICE }, { pinned: true }, testTenant))?.pinned, true);
  const list = await built.sessions.listByParticipant(ALICE);
  assert.equal(list.find((s) => s.id === s1.id)?.pinned, true);
  assert.equal(Boolean(list.find((s) => s.id === s2.id)?.pinned), false);

  const onlyPinned = await built.sessions.listParticipantPage(ALICE, { limit: 10, pinned: true });
  assert.deepEqual(
    onlyPinned.sessions.map((s) => s.id),
    [s1.id],
  );
  const onlyUnpinned = await built.sessions.listParticipantPage(ALICE, { limit: 10, pinned: false });
  assert.deepEqual(
    onlyUnpinned.sessions.map((s) => s.id),
    [s2.id],
  );

  const ownScope = scopeId("personal", ALICE);
  const pins = await built.app.listScopePins(testTenant, ownScope, { actorId: ALICE });
  assert.equal(pins?.canPin, true);
  assert.deepEqual(
    pins?.sessions.map((s) => s.id),
    [s1.id],
  );

  await built.app.unpinScopeSession(testTenant, ownScope, s1.id, { actorId: ALICE });
  assert.equal(Boolean((await built.sessions.getForParticipant(s1.id, ALICE))?.pinned), false);

  await built.sessions.pinSession(testTenant, ownScope, s1.id, ALICE);
  await built.sessions.unshareChat(testTenant, [s1.id], ALICE);
  assert.deepEqual((await built.app.listScopePins(testTenant, ownScope, { actorId: ALICE }))?.sessions, []);
});

test("bot and shared scope pins enforce role write checks and normal chat access filtering", async () => {
  const { built, createWebChat } = setup();

  const created = await built.app.personas!.create(ALICE, { name: "Ops Bot", instructions: "Help with ops." });
  assert.equal(created.status, "ok");
  const bot = created.value;
  const botScope = scopeId("persona", bot.id);

  await built.app.personas!.setAccess(ALICE, bot.id, [
    { scopeId: scopeId("personal", ALICE), role: "owner" },
    { scopeId: scopeId("personal", BOB), role: "read" },
  ]);

  const privateChat = await createWebChat(ALICE, "Ops Runbook");
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  try {
    const base = `http://localhost:${(server.address() as AddressInfo).port}`;

    const pinRes = await fetch(`${base}/v1/scope-pins/${privateChat.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ principalId: ALICE, scopeId: botScope }),
    });
    assert.equal(pinRes.status, 200);

    const bobWrite = await fetch(`${base}/v1/scope-pins/${privateChat.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ principalId: BOB, scopeId: botScope }),
    });
    assert.equal(bobWrite.status, 403);

    const carolRead = await fetch(`${base}/v1/scope-pins?scope=${encodeURIComponent(botScope)}&principalId=${CAROL}`);
    assert.equal(carolRead.status, 404);

    const aliceBot = (await (await fetch(`${base}/v1/personas/${bot.id}?principalId=${ALICE}`)).json()) as {
      persona: { pinnedSessions: Array<{ id: string }> };
    };
    assert.deepEqual(
      aliceBot.persona.pinnedSessions.map((s) => s.id),
      [privateChat.id],
    );

    const bobBotBefore = (await (await fetch(`${base}/v1/personas/${bot.id}?principalId=${BOB}`)).json()) as {
      persona: { pinnedSessions: Array<{ id: string }> };
    };
    assert.deepEqual(bobBotBefore.persona.pinnedSessions, []);

    const bobPinsBefore = (await (
      await fetch(`${base}/v1/scope-pins?scope=${encodeURIComponent(botScope)}&principalId=${BOB}`)
    ).json()) as { canPin: boolean; sessions: Array<{ id: string }> };
    assert.equal(bobPinsBefore.canPin, false);
    assert.deepEqual(bobPinsBefore.sessions, []);

    await built.sessions.addParticipant(privateChat.id, BOB);
    const bobBotAfter = (await (await fetch(`${base}/v1/personas/${bot.id}?principalId=${BOB}`)).json()) as {
      persona: { pinnedSessions: Array<{ id: string }> };
    };
    assert.deepEqual(
      bobBotAfter.persona.pinnedSessions.map((s) => s.id),
      [privateChat.id],
    );

    const listRes = (await (await fetch(`${base}/v1/personas?principalId=${ALICE}`)).json()) as {
      personas: Array<{ id: string; pinnedSessions: Array<{ id: string }> }>;
    };
    assert.deepEqual(
      listRes.personas.find((p) => p.id === bot.id)?.pinnedSessions.map((s) => s.id),
      [privateChat.id],
    );

    const unpinRes = await fetch(
      `${base}/v1/scope-pins/${privateChat.id}?scope=${encodeURIComponent(botScope)}&principalId=${ALICE}`,
      { method: "DELETE" },
    );
    assert.equal(unpinRes.status, 200);
    const aliceAfterUnpin = (await (
      await fetch(`${base}/v1/scope-pins?scope=${encodeURIComponent(botScope)}&principalId=${ALICE}`)
    ).json()) as { sessions: Array<{ id: string }> };
    assert.deepEqual(aliceAfterUnpin.sessions, []);
  } finally {
    server.close();
  }

  await built.directory.upsertGroup("G1", [ALICE], "slack");
  const groupScope = scopeId("group", "G1");
  const groupChat = await createWebChat(ALICE, "Group Spec", groupScope);
  assert.equal(
    (await built.app.pinScopeSession(testTenant, groupScope, groupChat.id, { actorId: ALICE })).status,
    "ok",
  );
  assert.equal(await built.app.listScopePins(testTenant, groupScope, { actorId: CAROL }), null);

  const orgScope = scopeId("org", orgId());
  assert.equal((await built.app.listScopePins(testTenant, orgScope, { actorId: BOB }))?.canPin, false);
  assert.equal(
    (await built.app.pinScopeSession(testTenant, orgScope, privateChat.id, { actorId: BOB })).status,
    "forbidden",
  );

  const subagent = await built.sessions.getOrCreateByThread("subagent:child-1", "dm", scopeId("personal", ALICE));
  await built.sessions.setParentSession(subagent.id, privateChat.id);
  await built.sessions.addParticipant(subagent.id, ALICE);
  assert.equal(
    (await built.app.pinScopeSession(testTenant, scopeId("personal", ALICE), subagent.id, { actorId: ALICE })).status,
    "invalid",
  );
});

test("team scope pins, capability authority boundaries, and agent sessions tool pin/unpin/list work end-to-end", async () => {
  const { built, createWebChat } = setup();
  await built.featureFlags.setEnabled("team_scopes", scopeId("org", orgId()), true, "admin");
  await built.teams!.apply(testTenant, { id: "platform", name: "Platform", addMembers: [ALICE] }, ALICE);
  const teamScope = scopeId("team", "platform");
  const chat = await createWebChat(ALICE, "Release Checklist");

  const claims = (extra: Partial<CapabilityClaims> = {}): CapabilityClaims => ({
    actorId: ALICE,
    scopeId: scopeId("personal", ALICE),
    audienceScopeId: scopeId("personal", ALICE),
    internalAudience: true,
    exp: Date.now() + 60_000,
    ...extra,
  });
  const humanClaims = claims({ personAuthority: true });
  const automationClaims = claims({});
  const botWorkClaims = claims({ botActor: true });

  assert.equal((await built.app.pinScopeSession(testTenant, teamScope, chat.id, automationClaims)).status, "forbidden");
  assert.equal((await built.app.pinScopeSession(testTenant, teamScope, chat.id, botWorkClaims)).status, "forbidden");
  assert.equal(
    (await built.app.pinScopeSession(testTenant, scopeId("personal", ALICE), chat.id, botWorkClaims)).status,
    "forbidden",
  );
  assert.equal(
    (await built.app.pinScopeSession(testTenant, scopeId("personal", ALICE), chat.id, automationClaims)).status,
    "forbidden",
  );
  assert.equal(
    (await built.app.pinScopeSession(testTenant, scopeId("personal", ALICE), chat.id, humanClaims)).status,
    "ok",
  );

  const fullSession = (await built.sessions.get(chat.id))!;
  const syscalls = built.sessionSyscalls.forTurn({
    tenant: testTenant,
    session: fullSession,
    scopeId: scopeId("personal", ALICE),
    capability: humanClaims,
    request: {
      surface: "web",
      actor: { id: ALICE, type: "internal" },
      conversation: { kind: "dm", threadRef: fullSession.threadRef, audience: [{ id: ALICE, type: "internal" }] },
    },
  });
  const reply = async (_id: string, _meta: unknown, result: unknown) => result;
  const tool = sessionTools({
    ref: { current: { sessionSyscalls: syscalls, sessionId: fullSession.id } },
    recordCall: async () => {},
    recordResult: reply,
    recordCoreAuthoredResult: reply,
  } as never).sessionTool;

  const pinOut = await tool.execute("tc-1", { action: "pin", scope: teamScope }, undefined, undefined, {} as never);
  assert.match((pinOut.content[0] as { text: string }).text, new RegExp(`Pinned session ${chat.id} to ${teamScope}`));

  const listScoped = await tool.execute(
    "tc-2",
    { action: "list", scope: teamScope },
    undefined,
    undefined,
    {} as never,
  );
  assert.match((listScoped.content[0] as { text: string }).text, /\[pinned\]/);
  assert.match((listScoped.content[0] as { text: string }).text, /Release Checklist/);

  const unpinOut = await tool.execute("tc-3", { action: "unpin", scope: teamScope }, undefined, undefined, {} as never);
  assert.match(
    (unpinOut.content[0] as { text: string }).text,
    new RegExp(`Unpinned session ${chat.id} from ${teamScope}`),
  );
  assert.deepEqual((await built.app.listScopePins(testTenant, teamScope, humanClaims))?.sessions, []);
});

test("listScopePinsBatch holds constant Postgres query count across 1 vs 3 distinct and repeated persona scopes", async () => {
  const { built, createWebChat } = setup();
  const personas: Array<{ scope: ScopeId; sessionId: string }> = [];
  for (const name of ["Ops", "Legal", "Finance"]) {
    const created = await built.personas!.create(ALICE, { name });
    assert.equal(created.status, "ok");
    const chat = await createWebChat(ALICE, `${name} pinned`);
    const scope = scopeId("persona", created.value.id);
    assert.equal((await built.app.pinScopeSession(testTenant, scope, chat.id, { actorId: ALICE })).status, "ok");
    personas.push({ scope, sessionId: chat.id });
  }
  const countQueries = (scopes: ScopeId[]) =>
    countPgQueries(() => built.app.listScopePinsBatch(testTenant, scopes, { actorId: ALICE }));
  await built.app.listScopePinsBatch(testTenant, [personas[0]!.scope], { actorId: ALICE });
  const one = await countQueries([personas[0]!.scope]);
  const threeDistinct = await countQueries(personas.map((p) => p.scope));
  const repeated = await countQueries([personas[0]!.scope, personas[1]!.scope, personas[0]!.scope, personas[2]!.scope]);
  assert.equal(one.result.get(personas[0]!.scope)?.[0]?.id, personas[0]!.sessionId);
  assert.equal(threeDistinct.result.size, 3);
  assert.equal(repeated.result.size, 3);
  assert.ok(one.count > 0);
  assert.equal(threeDistinct.count, one.count, `expected O(1) queries (1=${one.count}, 3=${threeDistinct.count})`);
  assert.equal(repeated.count, one.count, `expected O(1) queries with repeats (1=${one.count}, rep=${repeated.count})`);
});

async function countPgQueries<T>(fn: () => Promise<T>): Promise<{ count: number; result: T }> {
  let count = 0;
  const orig = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: Parameters<typeof orig>) {
    const sql = typeof args[0] === "string" ? args[0] : ((args[0] as { text?: string } | undefined)?.text ?? "");
    const head = sql.trimStart().toUpperCase();
    if (!["BEGIN", "COMMIT", "ROLLBACK", "SELECT SET_CONFIG"].some((p) => head.startsWith(p))) count++;
    return orig.apply(this, args);
  } as typeof orig;
  try {
    const result = await fn();
    return { count, result };
  } finally {
    pg.Client.prototype.query = orig;
  }
}

test("managed-group scope pins and manageableSkills verify room system actors in O(1) queries", async () => {
  const { built } = setup();
  const ref = "web:alice:00000000-0000-4000-8000-000000000099";
  const scope = sharedChatScope(ref);
  const chat = await built.sessions.getOrCreateByThread(ref, "group", scope, undefined, "web");
  const pin = await built.sessions.getOrCreateByThread("shared:pin-check", "group", scope, undefined, "slack");
  await built.sessions.updateTitle(pin.id, "Pinned");
  for (const id of [ALICE, BOB]) await built.sessions.addParticipant(chat.id, id);
  for (const id of [ALICE, BOB, `system:${scope}`]) await built.sessions.addParticipant(pin.id, id);
  assert.equal((await built.app.pinScopeSession(testTenant, scope, pin.id, { actorId: ALICE })).status, "ok");
  const scopeVersion = (await built.managedGroups.version(ref))!;
  const members = [ALICE, BOB].map((id) => ({ id, type: "internal" as const }));
  const v = {
    actorId: `system:${scope}`,
    scopeId: scope,
    audienceScopeId: scope,
    internalAudience: true,
    members,
    scopeVersion,
    exp: Date.now() + 6e4,
  } as CapabilityClaims;
  assert.equal((await built.app.listScopePins(testTenant, scope, v))?.sessions[0]?.id, pin.id);
  const skills = ["s1", "s2", "s3"].map((id) => ({ id, scopeId: scope, createdBy: ALICE })) as never;
  const run = (s: typeof skills) =>
    countPgQueries(() => built.app.manageableSkills(testTenant, s, `system:${scope}`, false));
  const [oneSkill, threeSkills] = [await run((skills as unknown[]).slice(0, 1) as never), await run(skills)];
  assert.equal(threeSkills.result.size, 3);
  assert.ok(oneSkill.count > 0 && threeSkills.count === oneSkill.count);
  assert.equal((await built.app.manageableSkills(testTenant, skills, ALICE.toUpperCase(), false)).size, 3);
  assert.equal(await built.app.canManageSkill((skills as unknown[])[0] as never, ALICE.toUpperCase(), false), true);
  await built.identity.deactivate(BOB);
  assert.equal(await built.app.listScopePins(testTenant, scope, v), null);
  assert.equal((await built.app.pinScopeSession(testTenant, scope, pin.id, v)).status, "forbidden");
  await built.identity.deactivate(ALICE);
  assert.equal((await built.app.manageableSkills(testTenant, skills, `system:${scope}`, false)).size, 0);
});
