import {
  channelPair,
  privateRoom,
  publicRoom,
  seedChannels,
  seedMembers,
  storeChannels,
  testChannel,
  testMember,
} from "./support/directory-fixtures.ts";
import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import pg from "pg";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerBotAccessAction } from "../src/slack/bot-access.ts";
import { createPostgresBotMemoryJobStore } from "../src/personas/bot-memory-job-store.ts";
import { botPageRole } from "../src/personas/bot-memory.ts";
import { createSlackTurnTransport } from "../src/slack/turn-transport.ts";
import { createTurnFlow } from "../src/surfaces/turn-flow.ts";
import { runSurfaceTurn } from "../src/surfaces/turn-driver.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { scopeActor, scopeId, type Destination, type TurnRequest } from "../src/types.ts";
import { failedTurnError } from "./support/failed-turn.ts";
import { selectDefaultSandbox } from "./support/default-sandbox.ts";
import { credentialHandle } from "../src/credentials/keychain.ts";
import { unsharedAppRefusal, type PersonaResult } from "../src/personas/persona-service.ts";
import { orgId } from "../src/config.ts";
import { provisionPersonaSlackChannel } from "../src/personas/persona-slack-channel.ts";
import { createPostgresPersonaStore, type PersonaVersion } from "../src/personas/persona-store.ts";
import { createPostgresUserStore } from "../src/identity/user-store.ts";
import { testMigratedDatabaseUrl } from "./support/test-database.ts";
import type { AddressInfo } from "node:net";
import { createInsecureTestServer } from "../src/api/server.ts";
import { CAPABILITY_TTL_MS, mintCapabilityToken, verifyCapabilityToken } from "../src/auth/capability-token.ts";
import { TEST_CAPABILITY_SECRET } from "./support/test-config.ts";
import { holdThread, liveRunClaims, liveRunStore } from "./support/live-run.ts";
import type { ProvisionOptions } from "../src/sandbox/sandbox.ts";
import { runNowSettled, settle } from "./support/settle.ts";
import { mockHeldTurns } from "./support/mock-agent.ts";
import { encodeRef, serviceCredRef } from "../src/acl/resource-ref.ts";
import type { DecisionBackend, DecisionRule } from "../src/decisions/decisions.ts";
import { ownerUrl, testTenant } from "./support/test-tenant.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { resolveCapabilityDestination } from "../src/api/capability-destination.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import { ambientTenant, withTenant } from "../src/tenants/context.ts";
import { TEST_TENANT } from "./support/test-tenant-id.ts";
import type { TurnExtra } from "./support/turn-extra.ts";

const ALICE = "U_ALICE";
const BOB = "U_BOB";
const CAROL = "U_CAROL";

function setup(overrides: Parameters<typeof buildApp>[1] = {}, maxAttempts?: number) {
  const databaseUrl = testMigratedDatabaseUrl();
  const built = buildApp(
    testConfig({
      databaseUrl,
      dataDir: mkdtempSync(join(tmpdir(), "personas-")),
      signingSecret: "test-secret",
      ...(maxAttempts ? { maxAttempts } : {}),
      apiBaseUrl: "https://core.example.com",
    }),
    overrides,
  );
  const personas = built.app.personas!;
  const sysprompt = async (who: string, conversation: TurnRequest["conversation"], botActor?: true) => {
    const result = await built.app.turn({
      surface: "test",
      actor: { externalId: who },
      conversation,
      text: "!sysprompt",
      ...(botActor ? { botActor } : {}),
    });
    assert.equal(result.status, "ok");
    const { reply = "", sessionId, persona } = result;
    return { reply, persona, sessionId: sessionId!, scopeId: (await built.sessions.get(sessionId!))!.scopeId };
  };
  const say = async (who: string, conversation: TurnRequest["conversation"], text: string) =>
    (await built.app.turn({ surface: "test", actor: { externalId: who }, conversation, text })).reply ?? "";
  return { built, personas, sysprompt, say, databaseUrl };
}

function ok<T>(result: PersonaResult<T>): T {
  assert.equal(result.status, "ok", JSON.stringify(result));
  return (result as { value: T }).value;
}

test("the creator owns the personas they make and others cannot see them", async () => {
  const { personas } = setup();
  const ada = ok(await personas.create(ALICE, { name: "Ada", instructions: "Answer in haiku." }));
  assert.equal(ada.role, "owner");
  assert.deepEqual(
    ok(await personas.list(ALICE)).map((p) => [p.name, p.role]),
    [["Ada", "owner"]],
  );
  assert.deepEqual(ok(await personas.list(BOB)), []);
  assert.equal((await personas.detail(BOB, ada.id)).status, "not_found");
});

test("sharing a bot with another bot does not share it with that bot's users", async () => {
  const { personas } = setup();
  const a = ok(await personas.create(ALICE, { name: "Assistant" }));
  const b = ok(
    await personas.create(BOB, { name: "persona:Ledger", access: [{ scopeId: `persona:${a.id}`, role: "write" }] }),
  );
  const chat = scopeId("personal", ALICE);
  assert.equal(await personas.role(ALICE, b.id), null);
  assert.equal(await personas.role(scopeActor(`persona:${a.id}`), b.id), "write");
  const fromA = { tenant: testTenant, via: [a.id], scopes: [chat] };
  const byName = await personas.consultation(testTenant, "persona:ledger", [], scopeId("persona", a.id));
  assert.deepEqual(byName, { id: b.id, direct: false });
  const room = scopeId("channel", "engineering");
  for (const scopes of [[room, chat], [room]]) {
    const visible = scopes.includes(chat);
    assert.equal((await personas.consultation(testTenant, a.name, scopes))?.id === a.id, visible);
    assert.equal(typeof (await personas.forTurn(b.id, ALICE, room, { ...fromA, scopes })) === "object", visible);
    const direct = await personas.forTurn(a.id, ALICE, room, { ...fromA, via: [], scopes });
    assert.equal(typeof direct === "object", visible);
  }
  ok(await personas.setAccess(BOB, b.id, [{ scopeId: `personal:${BOB}`, role: "owner" }]));
  assert.equal(typeof (await personas.forTurn(b.id, ALICE, chat, fromA)), "string");
  ok(await personas.setAccess(BOB, b.id, [{ scopeId: `persona:${a.id}`, role: "owner" }]));
});

test("a reader of both bots can extend chat to the receiving bot's users", async () => {
  const { personas } = setup();
  const reader = { scopeId: scopeId("personal", BOB), role: "read" };
  const a = ok(await personas.create(ALICE, { name: "Records", access: [reader] }));
  const b = ok(await personas.create(CAROL, { name: "Desk", access: [reader] }));
  const privateBot = ok(await personas.create(ALICE, { name: "Private" }));
  assert.equal((await personas.grantChat(testTenant, BOB, a.id, privateBot.id)).status, "forbidden");
  assert.equal((await personas.grantChat(testTenant, BOB, privateBot.id, b.id)).status, "not_found");
  ok(await personas.grantChat(testTenant, BOB, a.id, b.id));
  assert.equal(await personas.role(scopeActor(`persona:${b.id}`), a.id), "read");
  assert.equal(await personas.role(CAROL, a.id), null);
  assert.deepEqual(ok(await personas.list(BOB)).find((p) => p.id === b.id)?.chatBots, [a.id]);
  assert.deepEqual(ok(await personas.list(CAROL)).find((p) => p.id === b.id)?.chatBots, []);
});

test("readers chat, writers edit, only owners share, and the last owner cannot be removed", async () => {
  const { built, personas } = setup();
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  ok(
    await personas.setAccess(ALICE, ada.id, [
      { scopeId: scopeId("personal", ALICE), role: "owner" },
      { scopeId: scopeId("personal", BOB), role: "write" },
      { scopeId: scopeId("org", orgId()), role: "read" },
    ]),
  );
  assert.deepEqual(
    ok(await personas.list(CAROL)).map((p) => [p.name, p.role]),
    [["Ada", "read"]],
  );
  assert.equal((await personas.update(CAROL, ada.id, { description: "a reader edit" })).status, "forbidden");

  assert.equal(
    ok(await personas.update(BOB, ada.id, { description: "edited by a writer" })).description,
    "edited by a writer",
  );
  assert.equal((await personas.setAccess(BOB, ada.id, [])).status, "forbidden");
  assert.equal((await personas.remove(testTenant, BOB, ada.id, () => {})).status, "forbidden");

  const lastOwner = await personas.setAccess(ALICE, ada.id, [{ scopeId: scopeId("personal", BOB), role: "write" }]);
  assert.equal(lastOwner.status, "invalid");
  assert.equal(ok(await personas.detail(ALICE, ada.id)).access.filter((a) => a.role === "owner").length, 1);

  assert.equal(await built.app.managesScope(BOB, scopeId("persona", ada.id)), true);
  assert.equal(await built.app.managesScope(CAROL, scopeId("persona", ada.id)), false);
  ok(await personas.remove(testTenant, ALICE, ada.id, () => {}));
  assert.deepEqual(ok(await personas.list(ALICE)), []);
});

test("a conversation's persona shapes the turn only for people who hold a role on it", async () => {
  const { built, personas, sysprompt } = setup();
  const marker = "PERSONA-INSTRUCTIONS-7f3a";
  const ada = ok(await personas.create(ALICE, { name: "Ada", instructions: marker }));

  const dm = { kind: "dm" as const, threadRef: "dm:U_ALICE:personas" };
  const first = await sysprompt(ALICE, dm);
  assert.ok(!first.reply.includes(marker));
  const session = (await built.sessions.get(first.sessionId))!;
  ok(await personas.assign(ALICE, session, ada.id));
  assert.equal((await built.sessions.get(first.sessionId))?.personaId, ada.id);
  const worn = await sysprompt(ALICE, dm);
  assert.ok(worn.reply.includes(marker));
  assert.equal(worn.persona?.id, ada.id);

  const channel = { kind: "channel" as const, channelRef: "C_PERSONA", threadRef: "channel:C_PERSONA:t1" };
  const opened = await sysprompt(ALICE, channel);
  ok(await personas.assign(ALICE, (await built.sessions.get(opened.sessionId))!, ada.id));
  assert.ok(!(await sysprompt(BOB, channel)).reply.includes(marker));

  ok(
    await personas.setAccess(ALICE, ada.id, [
      { scopeId: scopeId("personal", ALICE), role: "owner" },
      { scopeId: scopeId("channel", "C_PERSONA"), role: "read" },
    ]),
  );
  assert.ok((await sysprompt(BOB, channel)).reply.includes(marker));
  assert.deepEqual(ok(await personas.list(BOB)), []);
  const bobDm = await sysprompt(BOB, { kind: "dm", threadRef: "dm:U_BOB:personas" });
  assert.equal((await personas.assign(BOB, (await built.sessions.get(bobDm.sessionId))!, ada.id)).status, "not_found");
});

test("a persona conversation stays private to the people in it, even from the persona's other owners", async () => {
  const { built, personas, sysprompt } = setup();
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  ok(
    await personas.setAccess(ALICE, ada.id, [
      { scopeId: scopeId("personal", ALICE), role: "owner" },
      { scopeId: scopeId("personal", BOB), role: "owner" },
    ]),
  );
  const bobChat = await sysprompt(BOB, { kind: "dm", threadRef: "dm:U_BOB:with-ada" });
  ok(await personas.assign(BOB, (await built.sessions.get(bobChat.sessionId))!, ada.id));
  assert.equal(await built.app.getSessionForViewer(bobChat.sessionId, { actorId: ALICE }), null);
  const aliceList = await built.app.listSessionPage(ALICE, { limit: 50, status: "active" });
  assert.ok(!aliceList.sessions.some((session) => session.id === bobChat.sessionId));
  const bobList = await built.app.listSessionPage(BOB, { limit: 50, status: "active" });
  assert.equal(bobList.sessions.find((session) => session.id === bobChat.sessionId)?.personaId, ada.id);
});

test("skills written into a persona show for everyone with a role on it, and nobody else", async () => {
  const { built, personas } = setup();
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  ok(
    await personas.setAccess(ALICE, ada.id, [
      { scopeId: scopeId("personal", ALICE), role: "owner" },
      { scopeId: scopeId("personal", BOB), role: "read" },
    ]),
  );
  const skill = await built.app.createOwnedSkill({
    principalId: ALICE,
    homeScope: scopeId("persona", ada.id),
    name: "review-checklist",
    description: "Use when reviewing a change.",
    body: "Check tests first.",
  });
  assert.equal(skill?.scopeId, scopeId("persona", ada.id));
  const sees = async (who: string) =>
    (await built.app.listVisibleSkills(who, false)).some((row) => row.skill?.id === skill!.id);
  assert.equal(await sees(ALICE), true);
  assert.equal(await sees(BOB), true);
  assert.equal(await sees(CAROL), false);
  await built.app.updateOwnedSkill(skill!.id, ALICE, { body: "Check tests last." }, { personAuthority: true });
  assert.equal(await sees(BOB), true);
  const person = { origin: { kind: "human" as const } };
  const ask = async (who: string, text: string, as: TurnExtra = person, thread = "plain") =>
    (
      await built.app.turn({
        surface: "test",
        actor: { externalId: who },
        text,
        ...as,
        conversation: { kind: "dm", threadRef: `dm:${who}:${thread}` },
      })
    ).reply ?? "";
  assert.match(await ask(BOB, "!skills"), /review-checklist/);
  assert.equal(await ask(BOB, "!skill review-checklist"), "Check tests last.");
  assert.doesNotMatch(await ask(CAROL, "!skills"), /review-checklist/);
  assert.match(await ask(CAROL, "!skill review-checklist"), /no skill file/);
  const fire = { surface: "cron", origin: { kind: "automation" as const } };
  assert.equal(await ask(BOB, "!skill review-checklist", fire, "cron"), "Check tests last.");
  assert.match(await ask(BOB, "!skill review-checklist", { ...person, botActor: true }, "bot"), /no skill file/);
  assert.match(await ask(BOB, "!skill review-checklist", { ...fire, botActor: true }, "botcron"), /no skill file/);
});

test("a persona's page lists its skills and the crons from conversations with it or channels it is pinned in, to people who can see them", async () => {
  const { built, personas, sysprompt } = setup();
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  ok(
    await personas.setAccess(ALICE, ada.id, [
      { scopeId: scopeId("personal", ALICE), role: "owner" },
      { scopeId: scopeId("personal", BOB), role: "read" },
      { scopeId: scopeId("channel", "C_ADA_PIN"), role: "read", pinned: true },
    ]),
  );
  const withAda = await sysprompt(ALICE, { kind: "dm", threadRef: "dm:U_ALICE:with-ada" });
  ok(await personas.assign(ALICE, (await built.sessions.get(withAda.sessionId))!, ada.id));
  const plain = await sysprompt(ALICE, { kind: "dm", threadRef: "dm:U_ALICE:plain" });
  const cron = (title: string, sessionId: string, ownerScopeId = scopeId("personal", ALICE)) =>
    built.sessions.get(sessionId).then((session) =>
      built.app.createCron({
        ownerScopeId,
        owner: ALICE,
        createdBy: ALICE,
        title,
        schedule: { everyMs: 3_600_000 },
        action: "summarize",
        sessionRef: session!.threadRef,
      }),
    );
  await cron("Ada digest", withAda.sessionId);
  await cron("Unrelated", plain.sessionId);
  await cron("Pinned channel check", plain.sessionId, scopeId("channel", "C_ADA_PIN"));
  const notes = { name: "notes", description: "d", body: "b" };
  await built.app.createOwnedSkill({ principalId: BOB, homeScope: scopeId("personal", BOB), ...notes });
  await built.app.createOwnedSkill({ principalId: ALICE, homeScope: scopeId("persona", ada.id), ...notes });
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  try {
    const base = `http://localhost:${(server.address() as AddressInfo).port}`;
    const cronsFor = async (who: string) => {
      const r = await fetch(`${base}/v1/personas/${ada.id}?principalId=${who}`);
      const { persona } = (await r.json()) as { persona: { crons: { title: string }[]; skills: { id: string }[] } };
      const opens = await Promise.all(persona.skills.map((s) => fetch(`${base}/v1/skills/${s.id}?principalId=${who}`)));
      return [...persona.crons.map((c) => c.title).sort(), ...opens.map((o) => o.status)];
    };
    assert.deepEqual(await cronsFor(ALICE), ["Ada digest", "Pinned channel check", 200]);
    assert.deepEqual(await cronsFor(BOB), [200]);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("credentials attached by an owner reach every turn that uses the persona, and leave with it", async () => {
  const { built, personas, sysprompt } = setup();
  const keychain = built.keychain;
  assert.ok(keychain, "keychain is configured in tests");
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  ok(
    await personas.setAccess(ALICE, ada.id, [
      { scopeId: scopeId("personal", ALICE), role: "owner" },
      { scopeId: scopeId("personal", BOB), role: "read" },
    ]),
  );
  const credential = await keychain.save({ ownerId: ALICE, service: "acme", secret: "s3cret", envKey: "ACME_TOKEN" });
  const bobOwn = await keychain.save({ ownerId: BOB, service: "bobsvc", secret: "b0b", envKey: "BOB_TOKEN" });
  assert.equal((await personas.attachCredential(BOB, ada.id, bobOwn.id)).status, "forbidden");
  ok(await personas.attachCredential(ALICE, ada.id, credential.id));
  assert.deepEqual(
    ok(await personas.detail(BOB, ada.id)).credentials.map((c) => c.service),
    ["acme"],
  );

  const dm = { kind: "dm" as const, threadRef: "dm:U_BOB:creds" };
  const opened = await sysprompt(BOB, dm);
  const handle = credentialHandle(credential);
  assert.ok(!opened.reply.includes(handle));
  ok(await personas.assign(BOB, (await built.sessions.get(opened.sessionId))!, ada.id));
  assert.ok((await sysprompt(BOB, dm)).reply.includes(handle));

  ok(await personas.remove(testTenant, ALICE, ada.id, () => {}));
  assert.ok(!(await sysprompt(BOB, dm)).reply.includes(handle));
});

test("with bot_memory, a Bot's DMs keep the speaker's memory and add the Bot's pages, changed only by its editors", async () => {
  const { built, personas, sysprompt, say, databaseUrl } = setup();
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  const reader = { scopeId: scopeId("personal", BOB), role: "read" as const };
  ok(await personas.setAccess(ALICE, ada.id, [{ scopeId: scopeId("personal", ALICE), role: "owner" }, reader]));
  const bot = scopeId("persona", ada.id);
  await built.memory.capture(scopeId("personal", ALICE), ["Alice's dentist visit is Friday."], Date.now());
  const withAda = async (who: string) => {
    const dm = { kind: "dm" as const, threadRef: `dm:${who}:ada` };
    ok(await personas.assign(who, (await built.sessions.get((await sysprompt(who, dm)).sessionId))!, ada.id));
    return dm;
  };
  const alice = await withAda(ALICE);
  const bob = await withAda(BOB);
  await built.featureFlags.setEnabled("bot_memory", bot, true, ALICE);
  await built.memoryPages
    .forTenant(testTenant)
    .create(
      bot,
      { name: "Orientation", description: "When orientation runs", type: "project", body: "Tuesdays in the Pier room" },
      { actorId: ALICE, source: "tool" },
    );
  assert.match(await say(ALICE, alice, "!memorysearch dentist"), /Friday/);
  const shown = (await sysprompt(BOB, bob)).reply;
  assert.ok(shown.includes("- [Orientation](orientation) — When orientation runs") && !shown.includes("Pier room"));
  assert.ok(shown.includes("Memories recalled for a message arrive under"));
  const toolsIn = async (who: string, dm: typeof alice) => {
    const held = built.app.turn({
      surface: "test",
      actor: { externalId: who },
      conversation: dm,
      origin: { kind: "human" },
      text: `!hold ${who}`,
    });
    await settle(async () => mockHeldTurns.get(who) !== undefined);
    const { tools } = mockHeldTurns.get(who)!;
    await built.featureFlags.setEnabled("bot_memory", bot, false, ALICE);
    assert.equal(await tools.memoryPages!.recheck(), undefined);
    await built.featureFlags.setEnabled("bot_memory", bot, true, ALICE);
    mockHeldTurns.release(who);
    await held;
    return [tools.memoryPages?.scope, tools.memoryPages?.writable, typeof tools.memoryAdd];
  };
  assert.deepEqual(await toolsIn(ALICE, alice), [bot, true, "function"]);
  assert.deepEqual(await toolsIn(BOB, bob), [bot, false, "function"]);
  const jobs = createPostgresBotMemoryJobStore(databaseUrl);
  const pending = async () => (await jobs.pending(testTenant, bot)).length;
  assert.equal(await pending(), 1, "only the editor's DM is queued");
  const channel = { kind: "channel" as const, channelRef: "C_PAGES", threadRef: "channel:C_PAGES:1" };
  const owner = { scopeId: scopeId("personal", ALICE), role: "owner" as const };
  const share = { scopeId: scopeId("channel", "C_PAGES"), role: "read" as const, pinned: true };
  ok(await personas.setAccess(ALICE, ada.id, [owner, reader, share]));
  const shared = await sysprompt(CAROL, channel);
  assert.match(shared.reply, /\(orientation\)/);
  assert.doesNotMatch(shared.reply, /dentist/);
  assert.equal(await pending(), 1);
  await built.app.turn({
    surface: "test",
    actor: { externalId: ALICE },
    conversation: channel,
    origin: { kind: "human" },
    text: "Orientation is moving",
  });
  const history = await built.sessions.getItems(shared.sessionId);
  assert.equal(history.find((i) => i.body.speakerId === ALICE)?.body.botMemoryScope, bot);
  assert.equal(await pending(), 2);
  ok(await personas.setAccess(ALICE, ada.id, [owner, reader]));
  const unshared = await built.app.turn({
    surface: "test",
    actor: { externalId: ALICE },
    conversation: channel,
    personaId: ada.id,
    text: "!sysprompt",
  });
  assert.doesNotMatch(unshared.reply ?? "", /\(orientation\)/);
  assert.match((await sysprompt(BOB, bob)).reply, /\(orientation\)/);
  ok(await personas.setAccess(ALICE, ada.id, [owner, { scopeId: scopeId("org", orgId()), role: "read" }]));
  assert.equal(await botPageRole(personas, ALICE, ada.id, share.scopeId), null);
  assert.equal(await botPageRole(personas, ALICE, ada.id, share.scopeId, true), "owner");
});

test("a consulted bot can use its own credential grant until it is revoked", async () => {
  const { built, personas } = setup({}, 1);
  const relay = ok(
    await personas.create(ALICE, {
      name: "Relay",
      access: [{ scopeId: scopeId("personal", BOB), role: "read" }],
    }),
  );
  const target = ok(
    await personas.create(ALICE, { name: "Records", access: [{ scopeId: `persona:${relay.id}`, role: "read" }] }),
  );
  const keychain = built.keychain!;
  const cred = await keychain.save({ ownerId: ALICE, service: "records", envKey: "RECORDS_TEST", secret: "fixture" });
  const { grantId } = ok(await personas.attachCredential(ALICE, target.id, cred.id));
  const org = scopeId("org", orgId());
  const service = "records-search";
  await built.serviceCreds.setServiceCredential(org, {
    slug: service,
    name: "Search",
    secret: "fixture",
    host: "records.example.com",
  });
  await built.acl.grant(testTenant, {
    ownerScopeId: org,
    ref: encodeRef(serviceCredRef(service)),
    granteeScopeId: scopeId("persona", target.id),
    permission: "read",
    grantedBy: ALICE,
  });
  const request = async (id: string) => {
    const scope = scopeId("personal", id);
    await selectDefaultSandbox(built, id, scope);
    const parent = await built.sessions.getOrCreateByThread(`dm:${id}:relay`, "dm", scope);
    const child = await built.sessions.getOrCreateByThread(`agent:main:subagent:${id}-relay`, "dm", scope);
    const actor = { id, type: "internal" as const };
    await built.sessions.setParentSession(child.id, parent.id);
    await built.sessions.setPersona(child.id, target.id);
    await built.sessions.addParticipant(child.id, id);
    await built.sessions.setSpawnMeta(child.id, {
      surface: "web",
      actor,
      conversation: { kind: "dm", threadRef: parent.threadRef, audience: [actor] },
      personaId: target.id,
      personaVia: [relay.id],
    });
    return {
      surface: "web",
      actor: { externalId: id },
      conversation: { kind: "dm", threadRef: child.threadRef },
      personaId: target.id,
      text: `!execute ${JSON.stringify({ command: 'test -n "$RECORDS_TEST" && echo available', credentials: [credentialHandle(cred)] })}`,
      origin: { kind: "automation" },
    } as TurnRequest;
  };
  const allow = await request(BOB);
  assert.ok((await built.app.turn({ ...allow, text: "!sysprompt" })).reply?.includes(service));
  const result = await built.app.turn(allow);
  assert.equal(result.status, "ok", JSON.stringify(result));
  assert.match(result.reply ?? "", /available/);
  ok(await personas.detachCredential(ALICE, target.id, grantId, () => {}));
  assert.match(await failedTurnError(built, allow), /credential handle is not available/);
});

const ownerOf = (who: string) => ({ scopeId: scopeId("personal", who), role: "owner" as const });

test("what a persona holds reaches the turns that wear it, and only its writers can give it a computer", async () => {
  const { built, personas, sysprompt, say } = setup();
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  const home = scopeId("persona", ada.id);
  const org = scopeId("org", orgId());
  const credential = { slug: "ada-search", name: "Ada search", secret: "synthetic-key", host: "search.example.com" };
  await built.serviceCreds.setServiceCredential(org, credential);
  await built.acl.grant(testTenant, {
    ownerScopeId: org,
    ref: encodeRef(serviceCredRef("ada-search")),
    granteeScopeId: home,
    permission: "read",
    grantedBy: ALICE,
  });
  const note = { id: "ada-notes", name: "notes.txt", path: "notes.txt", mimetype: "text/plain" };
  await built.files.put({
    ...note,
    ownerScopeId: home,
    createdBy: ALICE,
    direction: "in",
    data: Buffer.from("tag it"),
  });
  ok(await personas.setAccess(ALICE, ada.id, [ownerOf(ALICE), { scopeId: scopeId("personal", BOB), role: "read" }]));
  const backend = await built.sandboxResources.defaultBackend();
  await assert.rejects(built.sandboxResources.create(BOB, home, backend), /permission/);
  const box = await built.sandboxResources.create(ALICE, home, backend);
  assert.equal(box.ownerScopeId, home);
  const dm = { kind: "dm" as const, threadRef: "dm:U_ALICE:org-cred" };
  const reads = async () => [
    (await sysprompt(ALICE, dm)).reply.includes("ada-search"),
    (await say(ALICE, dm, `!read shared/open-persona-${ada.id}/ada-notes/notes.txt`)).includes("tag it"),
  ];
  assert.deepEqual(await reads(), [false, false]);
  ok(await personas.assign(ALICE, (await built.sessions.getByThread(dm.threadRef))!, ada.id));
  assert.deepEqual(await reads(), [true, true]);
  const onBox = {
    command: 'test -n "$AGENT_CREDENTIAL_TOKEN" && echo "lent to ${AGENT_API_URL%%:*}"',
    credentials: ["ada-search"],
    sandboxId: box.id,
  };
  assert.equal(await say(ALICE, dm, `!execute ${JSON.stringify(onBox)}`), "lent to https");
});

test("a webhook a persona holds fires wearing the persona", async () => {
  const { built, personas } = setup();
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  const hook = await built.app.createWebhook({
    ownerScopeId: scopeId("persona", ada.id),
    owner: ALICE,
    createdBy: ALICE,
    action: "triage the event",
    verification: { scheme: "token", secret: "synthetic-hook-token" },
    destination: { type: "slack", target: "D_ALICE", audienceScopeId: scopeId("personal", ALICE) },
  });
  const delivery = { headers: {}, rawBody: "{}", presentedToken: "synthetic-hook-token" };
  assert.equal((await built.webhookReceiver.deliver(hook.id, delivery)).status, 202);
  const fired = async () =>
    (await built.deliveries.pending("slack")).filter((d) => d.provenance?.trigger === "webhook");
  await settle(async () => (await fired()).length > 0);
  assert.deepEqual(
    (await fired()).map((d) => d.destination.persona?.name),
    ["Ada"],
  );
});

test("credentials attached to a persona reach a Slack bot's turns that use it", async () => {
  const { built, personas, sysprompt } = setup();
  const BOT = "U_RELEASEBOT";
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  ok(
    await personas.setAccess(ALICE, ada.id, [
      { scopeId: scopeId("personal", ALICE), role: "owner" },
      { scopeId: scopeId("personal", BOT), role: "read" },
    ]),
  );
  const credential = await built.keychain!.save({
    ownerId: ALICE,
    service: "acme",
    secret: "s3cret",
    envKey: "ACME_TOKEN",
  });
  ok(await personas.attachCredential(ALICE, ada.id, credential.id));
  const dm = { kind: "dm" as const, threadRef: "dm:U_RELEASEBOT:creds" };
  const opened = await sysprompt(BOT, dm, true);
  ok(await personas.assign(BOT, (await built.sessions.get(opened.sessionId))!, ada.id));
  assert.ok((await sysprompt(BOT, dm, true)).reply.includes(credentialHandle(credential)));
});

test("linking a sign-in keeps persona authorship and grants with the person", async () => {
  const url = testMigratedDatabaseUrl();
  const users = createPostgresUserStore(url);
  const store = createPostgresPersonaStore(url);
  const persona = await store.create(
    { name: "Ada" },
    [{ scopeId: scopeId("personal", "alias@example.com"), role: "owner" }],
    "alias@example.com",
  );
  assert.equal(persona.createdBy, "alias@example.com");
  await users.link({
    principalId: "alias@example.com",
    canonicalId: "canon@example.com",
    evidence: "test",
    linkedBy: "admin",
    createdAt: Date.now(),
  });
  assert.equal((await store.get(persona.id))?.createdBy, "canon@example.com");
  assert.equal((await store.access(persona.id))[0]?.grantedBy, "canon@example.com");
  assert.equal((await store.versions(persona.id, { limit: 1 })).versions[0]?.editedBy, "canon@example.com");
});

test("every edit that changes a persona is a version anyone with a role can read, and writers can roll back", async () => {
  const { personas } = setup();
  const ada = ok(await personas.create(ALICE, { name: "Ada", instructions: "Answer in haiku." }));
  ok(
    await personas.setAccess(ALICE, ada.id, [
      { scopeId: scopeId("personal", ALICE), role: "owner" },
      { scopeId: scopeId("personal", BOB), role: "write" },
      { scopeId: scopeId("personal", CAROL), role: "read" },
    ]),
  );
  assert.equal(ada.version, 1);
  assert.equal(ok(await personas.update(BOB, ada.id, { instructions: "Answer in limericks." })).version, 2);
  assert.equal(ok(await personas.update(BOB, ada.id, { instructions: "Answer in limericks." })).version, 2);
  assert.equal(ok(await personas.update(ALICE, ada.id, { icon: { kind: "emoji", value: "🎨" } })).version, 3);

  const newest = ok(await personas.versions(CAROL, ada.id, { limit: 2, full: true }));
  assert.deepEqual(
    [
      newest.more,
      (newest.versions as PersonaVersion[]).map((v) => [v.version, v.editedBy, v.instructions, v.icon?.kind ?? null]),
    ],
    [
      true,
      [
        [3, ALICE, "Answer in limericks.", "emoji"],
        [2, BOB, "Answer in limericks.", "emoji"],
      ],
    ],
  );
  const older = ok(await personas.versions(CAROL, ada.id, { before: 2, limit: 2, full: true }));
  assert.deepEqual(
    [older.more, (older.versions as PersonaVersion[]).map((v) => [v.version, v.instructions])],
    [false, [[1, "Answer in haiku."]]],
  );
  assert.equal((await personas.restore(CAROL, ada.id, 1)).status, "forbidden");
  assert.equal((await personas.restore(BOB, ada.id, 9)).status, "not_found");

  const restored = ok(await personas.restore(BOB, ada.id, 1));
  assert.deepEqual([restored.version, restored.instructions, restored.icon], [4, "Answer in haiku.", ada.icon]);
  const latest = ok(await personas.versions(ALICE, ada.id, { limit: 1, full: true })).versions[0] as PersonaVersion;
  assert.deepEqual(
    [latest.version, latest.restoredFrom, latest.editedBy, latest.instructions],
    [4, 1, BOB, "Answer in haiku."],
  );
  assert.equal(ok(await personas.detail(CAROL, ada.id)).instructions, "Answer in haiku.");
});

test("the versions API pages who and when, with content on request", async () => {
  const { built, personas } = setup();
  const ada = ok(await personas.create(ALICE, { name: "Ada", instructions: "one" }));
  for (const text of ["two", "three"]) ok(await personas.update(ALICE, ada.id, { instructions: text }));
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  try {
    const base = `http://localhost:${(server.address() as AddressInfo).port}/v1/personas/${ada.id}/versions`;
    const get = async (path: string) => {
      const r = await fetch(`${base}${path}${path.includes("?") ? "&" : "?"}principalId=${ALICE}`);
      return [r.status, (await r.json()) as any] as const;
    };
    const [, first] = await get("");
    assert.deepEqual(
      [first.more, first.versions.map((v: { version: number }) => v.version), "instructions" in first.versions[0]],
      [false, [3, 2, 1], false],
    );
    const [, rest] = await get("?before=3&limit=1&full=1");
    assert.deepEqual(
      [rest.more, rest.versions.map((v: { version: number; instructions: string }) => [v.version, v.instructions])],
      [true, [[2, "two"]]],
    );
    assert.equal((await get("?limit=0"))[0], 400);
    assert.equal((await get("?limit=1e30"))[0], 400);
    assert.equal((await get("?limit=1000"))[1].versions.length, 3);
    assert.equal((await get("?before=zero"))[0], 400);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("a destination stored from a persona turn (a cron, watch or loop) does not freeze the persona", () => {
  const destination = { type: "slack", target: "C_ADA:t1", persona: { id: "p-ada", name: "Ada" } } as const;
  const resolved = resolveCapabilityDestination(
    { actorId: ALICE, scopeId: scopeId("channel", "C_ADA"), destination, exp: Date.now() + 60_000 },
    undefined,
  );
  assert.deepEqual(resolved, { ok: true, destination: { type: "slack", target: "C_ADA:t1" } });
});

test("a Slack channel can only be given read access to a persona", async () => {
  const { personas } = setup();
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  const owner = { scopeId: scopeId("personal", ALICE), role: "owner" as const };
  for (const role of ["write", "owner"] as const)
    assert.equal((await personas.setAccess(ALICE, ada.id, [owner, { scopeId: "channel:C1", role }])).status, "invalid");
  ok(await personas.setAccess(ALICE, ada.id, [owner, { scopeId: "channel:C1", role: "read" }]));
  assert.deepEqual(
    ok(await personas.detail(ALICE, ada.id)).access.map((a) => [a.scopeId, a.role]),
    [
      [scopeId("personal", ALICE), "owner"],
      ["channel:C1", "read"],
    ],
  );
});

test("what a persona conversation posts carries the persona, so Slack can name it", async () => {
  const { built, personas, sysprompt } = setup();
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  let captured: ProvisionOptions | undefined;
  const provision = built.sandbox.provision.bind(built.sandbox);
  built.sandbox.provision = (owner, opts) => {
    captured = opts;
    return provision(owner, opts);
  };
  const channel = { kind: "channel" as const, channelRef: "C_ADA", threadRef: "channel:C_ADA:t1" };
  const opened = await sysprompt(ALICE, channel);
  const computers = built.sandboxResources.forTurn({
    actorId: ALICE,
    scopeId: opened.scopeId,
    isCurrent: async () => true,
  });
  const computer = await computers.create(ALICE, opened.scopeId, await built.sandboxResources.defaultBackend());
  await computers.setDefault(ALICE, opened.scopeId, computer.id);
  const run = async () => {
    const result = await built.app.turn({
      surface: "test",
      actor: { externalId: ALICE },
      conversation: channel,
      deliveryTarget: "C_ADA:t1",
      text: "!run true",
    });
    assert.equal(result.status, "ok");
    return (await verifyCapabilityToken(captured!.env!.AGENT_API_TOKEN!, TEST_CAPABILITY_SECRET))!;
  };
  assert.equal((await run()).destination?.persona, undefined);

  ok(await personas.assign(ALICE, (await built.sessions.get(opened.sessionId))!, ada.id));
  const claims = await run();
  assert.deepEqual(claims.destination?.persona, { id: ada.id, name: "Ada", icon: ada.icon });
  await seedMembers(built.app, [testMember(BOB, "Bob")]);
  const reached = await built.app.reachNow({
    tenant: ambientTenant(),
    senderId: ALICE,
    senderScope: claims.scopeId,
    recipient: "Bob",
    text: "Hello from Ada",
    currentDestination: claims.destination!,
  });
  assert.ok(reached.ok, JSON.stringify(reached));
  assert.deepEqual(reached.delivery.destination.persona, { id: ada.id, name: "Ada", icon: ada.icon });

  captured = undefined;
  const cron = await built.app.createCron({
    ownerScopeId: opened.scopeId,
    owner: ALICE,
    createdBy: ALICE,
    title: "Ada check-in",
    schedule: { everyMs: 3_600_000 },
    action: "!run true",
    sessionRef: channel.threadRef,
    destination: { type: "slack", target: "C_ADA:t1", audienceScopeId: scopeId("channel", "C_ADA") },
  });
  await runNowSettled(built.scheduler, cron.id);
  const firedWith = captured as ProvisionOptions | undefined;
  assert.ok(firedWith, "the cron's turn ran");
  const fired = (await verifyCapabilityToken(firedWith.env!.AGENT_API_TOKEN!, TEST_CAPABILITY_SECRET))!;
  assert.ok(fired.memory?.read.includes(scopeId("persona", ada.id)), "the cron's turn wears the persona");
  assert.deepEqual(
    (await built.deliveries.pending("slack"))
      .filter((d) => d.provenance?.trigger === "cron")
      .map((d) => d.destination.persona),
    [{ id: ada.id, name: "Ada", icon: ada.icon }],
  );
  const request = { surface: "cron", origin: { kind: "automation" as const }, actor: { externalId: ALICE } };
  await built.approvals.put("A1", {
    sessionId: opened.sessionId,
    command: "publish",
    request: { ...request, conversation: channel, text: "publish", personaId: ada.id },
  });
  const [card] = (await built.deliveries.pending("principal")).filter((d) => d.destination.commandApprovalId);
  const worn = { id: ada.id, name: "Ada", icon: ada.icon };
  assert.deepEqual(card?.destination.persona, worn, "its approval card is the persona's too");
  assert.equal(card?.destination.account, undefined, "a persona with no app of its own names none");

  built.slackInstallation.hasPersonaApp = async (id) => id === ada.id;
  const app = { id: `persona:${ada.id}` };
  const wornWithApp = { ...worn, app: app.id };
  const named = (d: { destination?: Destination } | undefined) => [d?.destination?.persona, d?.destination?.account];
  const withApp = await run();
  assert.deepEqual(named(withApp), [wornWithApp, app], "a persona with its own Slack app names it");
  const sharedBot = { id: "default", workspace: "T1" };
  const reachFrom = async (currentDestination: Destination) => {
    const r = await built.app.reachNow({
      tenant: ambientTenant(),
      senderId: ALICE,
      senderScope: withApp.scopeId,
      recipient: "Bob",
      text: "Hello as Ada",
      currentDestination,
    });
    return r.ok && named(r.delivery);
  };
  assert.deepEqual(
    [
      await reachFrom(withApp.destination!),
      await reachFrom({ type: "chat-x", target: "chat-x:room", persona: wornWithApp, account: { id: "chat-x-1" } }),
      await reachFrom({ type: "slack", target: "C9:1.0", persona: wornWithApp, account: sharedBot }),
    ],
    [
      [wornWithApp, app],
      [wornWithApp, app],
      [wornWithApp, sharedBot],
    ],
    "the persona's app off Slack, and on Slack the app the conversation speaks through",
  );
  await runNowSettled(built.scheduler, cron.id);
  const fires = (await built.deliveries.pending("slack")).filter((d) => d.provenance?.trigger === "cron");
  assert.deepEqual(named(fires.at(-1)), [wornWithApp, app], "the cron's next fire goes out through the app");
  await built.approvals.put("A2", {
    sessionId: opened.sessionId,
    command: "publish",
    request: { ...request, conversation: channel, text: "publish", personaId: ada.id },
  });
  const cards = (await built.deliveries.pending("principal")).filter((d) => d.destination.commandApprovalId);
  assert.deepEqual(named(cards.at(-1)), [wornWithApp, app], "and so does its approval card");
});

test("a persona pinned in a channel is worn by every conversation there until it's unpinned", async () => {
  const { built, personas, sysprompt } = setup();
  const ada = ok(await personas.create(ALICE, { name: "Ada", icon: { kind: "emoji", value: "🎨" } }));
  const bea = ok(await personas.create(ALICE, { name: "Bea" }));
  const owner = { scopeId: scopeId("personal", ALICE), role: "owner" as const };
  const channel = { scopeId: "channel:C_PIN", role: "read" as const };
  const thread = (n: number) => ({ kind: "channel" as const, channelRef: "C_PIN", threadRef: `channel:C_PIN:t${n}` });

  assert.equal((await sysprompt(CAROL, thread(1))).persona, undefined);
  assert.equal(
    (await personas.setAccess(ALICE, ada.id, [{ ...owner, pinned: true }])).status,
    "invalid",
    "only a channel can be pinned",
  );
  ok(await personas.setAccess(ALICE, ada.id, [owner, { ...channel, pinned: true }]));
  assert.equal(
    ok(await personas.detail(ALICE, ada.id)).access.find((a) => a.scopeId === "channel:C_PIN")?.pinned,
    true,
  );

  const pinnedTurn = await sysprompt(CAROL, thread(2));
  assert.equal(pinnedTurn.persona?.id, ada.id);
  const replies = (await built.sessions.getItems(pinnedTurn.sessionId)).filter((i) => i.kind === "AgentMessage");
  assert.deepEqual(
    replies.map((i) => i.body.personaId),
    [ada.id],
    "the reply records the persona that wore it",
  );

  const second = await personas.setAccess(ALICE, bea.id, [owner, { ...channel, pinned: true }]);
  assert.equal(second.status, "invalid");
  assert.match((second as { message: string }).message, /already has another persona pinned/);
  ok(await personas.setAccess(ALICE, bea.id, [owner, channel]));

  ok(await personas.setAccess(ALICE, ada.id, [owner, channel]));
  assert.equal((await sysprompt(CAROL, thread(3))).persona, undefined, "unpinned");
  ok(await personas.setAccess(ALICE, bea.id, [owner, { ...channel, pinned: true }]));
  assert.equal((await sysprompt(CAROL, thread(4))).persona?.id, bea.id);

  ok(await personas.setAccess(ALICE, ada.id, [owner, { scopeId: "group:G_PIN", role: "read", pinned: true }]));
  const group = { kind: "group" as const, channelRef: "G_PIN", threadRef: "grp:G_PIN:t1" };
  assert.equal((await sysprompt(CAROL, group)).persona?.id, ada.id);
});

test("rooms that pin a persona share its notebook, read by every conversation that uses the persona", async () => {
  const { built, personas, sysprompt, say } = setup();
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  const pin = (id: string) => ({ scopeId: scopeId("channel", id), role: "read" as const, pinned: true });
  const owner = { scopeId: scopeId("personal", ALICE), role: "owner" as const };
  ok(await personas.setAccess(ALICE, ada.id, [owner, pin("C_ONE"), pin("C_TWO")]));
  const publishMembers = [ALICE, BOB].map((externalId) => ({ externalId }));
  const room = (id: string) => ({
    kind: "channel" as const,
    channelRef: id,
    threadRef: `channel:${id}:t1`,
    publishMembers,
  });
  const dm = (who: string) => ({ kind: "dm" as const, threadRef: `dm:${who}:notes` });
  await built.memory.capture(scopeId("channel", "C_ONE"), ["The room met on Mondays."], Date.now());
  assert.equal(await say(ALICE, room("C_ONE"), "!memorysearch Mondays"), "");
  assert.equal(await say(ALICE, room("C_ONE"), "!memoryremember The launch moved to March 3."), "remembered 1");
  assert.doesNotMatch(await built.memory.read(scopeId("channel", "C_ONE")), /March 3/);
  assert.match(await say(BOB, room("C_TWO"), "!memorysearch launch moved"), /March 3/);
  assert.equal(await say(BOB, dm(BOB), "!memorysearch launch moved"), "");
  ok(await personas.assign(ALICE, (await built.sessions.get((await sysprompt(ALICE, dm(ALICE))).sessionId))!, ada.id));
  assert.match(await say(ALICE, dm(ALICE), "!memorysearch launch moved"), /March 3/);
  assert.equal(await say(ALICE, dm(ALICE), "!memoryremember Alice likes short replies."), "remembered 1");
  assert.doesNotMatch(await built.memory.read(scopeId("persona", ada.id)), /short replies/);
  const home = scopeId("personal", scopeActor(scopeId("persona", ada.id)));
  let tidyTurn: ProvisionOptions | undefined;
  const provision = built.sandbox.provision.bind(built.sandbox);
  built.sandbox.provision = (owner, opts) => provision(owner, (tidyTurn = opts));
  const computers = built.sandboxResources.forTurn({ actorId: ALICE, scopeId: home, isCurrent: async () => true });
  const computer = await computers.create(ALICE, home, await built.sandboxResources.defaultBackend());
  await computers.setDefault(ALICE, home, computer.id);
  const tidy = (await built.crons.list()).find((cron) => cron.ownerScopeId === scopeId("persona", ada.id))!;
  await built.crons.update(tidy.id, { action: "!run true" });
  await runNowSettled(built.scheduler, tidy.id);
  const tidied = await verifyCapabilityToken(tidyTurn!.env!.AGENT_API_TOKEN!, TEST_CAPABILITY_SECRET);
  assert.equal(tidied?.memory?.write, scopeId("persona", ada.id));
});

test("a persona's default model starts its new conversations, unless the turn asks for another", async () => {
  const { built, personas } = setup();
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  ok(
    await personas.setAccess(ALICE, ada.id, [
      { scopeId: scopeId("personal", ALICE), role: "owner" },
      { scopeId: "channel:C_MODEL", role: "read", pinned: true },
    ]),
  );
  await built.config.setRuntimeSelection(scopeId("persona", ada.id), { modelId: "gpt-5.5" });
  const turn = (n: number, model?: string) =>
    built.app.turn({
      surface: "test",
      actor: { externalId: ALICE },
      conversation: { kind: "channel", channelRef: "C_MODEL", threadRef: `channel:C_MODEL:t${n}` },
      text: "hi",
      ...(model ? { model } : {}),
    });
  assert.equal((await turn(1)).runtime?.modelId, "gpt-5.5");
  assert.notEqual((await turn(2, "claude-sonnet-4-6")).runtime?.modelId, "gpt-5.5");
});

test("an agent's runtime write lands on the scope it names, only where it may write, never silently on its own", async () => {
  const { built, personas } = setup();
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  ok(await personas.setAccess(ALICE, ada.id, [{ scopeId: scopeId("personal", ALICE), role: "owner" }]));
  await built.modelCredentials.set("openai", "test-openai-key", ALICE);
  const server = createInsecureTestServer(built.app, {
    ...testCore(built),
    capabilitySecret: TEST_CAPABILITY_SECRET,
    runs: liveRunStore(),
  });
  server.listen(0);
  try {
    const put = async (actorId: string, scope = `persona:${ada.id}`) =>
      fetch(`http://localhost:${(server.address() as AddressInfo).port}/v1/runtime-config`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-agent-capability": await mintCapabilityToken(
            {
              ...liveRunClaims(actorId),
              actorId,
              scopeId: scopeId("personal", actorId),
              exp: Date.now() + CAPABILITY_TTL_MS,
            },
            TEST_CAPABILITY_SECRET,
          ),
        },
        body: JSON.stringify({ scopeId: scope, modelId: "gpt-6.1-sol" }),
      });
    assert.equal((await put(BOB)).status, 403);
    assert.equal((await put(ALICE, "channel:C_ELSEWHERE")).status, 403);
    assert.equal((await put(ALICE)).status, 200);
    assert.equal((await built.config.getRuntimeSelectionDurable(scopeId("persona", ada.id)))?.modelId, "gpt-6.1-sol");
    assert.equal(await built.config.getRuntimeSelectionDurable(scopeId("personal", ALICE)), null);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("one turn_start call routes a DM to the persona it is addressed to, alongside model routing", async () => {
  const states: string[] = [];
  let toAda = 0.9;
  const decisionBackend: DecisionBackend = {
    async choose({ state }) {
      states.push(state);
      return { "route-ada": { ada: toAda, keep: 1 - toAda }, deep: { deep: 0.8, keep: 0.2 } };
    },
  };
  const { built, personas, sysprompt } = setup({ decisionBackend });
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  const by = { actorId: ALICE };
  await built.decisions!.saveProvider(testTenant, { id: "gw", protocol: "chat-completions" }, by);
  const rule = (id: string, option: string, chosen: Omit<DecisionRule["options"][string], "description">) =>
    built.decisions!.saveRule(
      testTenant,
      {
        id,
        hook: "turn_start",
        question: id,
        options: { keep: { description: "No", action: "keep" }, [option]: { description: "Yes", ...chosen } },
        model: { provider: "gw", model: "example/decision-model" },
        mode: "enforce",
        onError: "keep",
      },
      by,
    );
  await rule("route-ada", "ada", { action: "use_persona", persona: ada.id });
  await rule("deep", "deep", { action: "use_runtime", runtime: { modelId: "gpt-5.5" } });

  const first = await sysprompt(ALICE, { kind: "dm", threadRef: "dm:U_ALICE:routed" });
  assert.equal(first.persona?.id, ada.id);
  assert.equal((await built.sessions.get(first.sessionId))?.personaId, ada.id);
  assert.equal(states.length, 1);
  assert.match(states[0]!, /conversation: dm/);

  toAda = 0.1;
  const plain = await built.app.turn({
    surface: "test",
    actor: { externalId: ALICE },
    conversation: { kind: "dm", threadRef: "dm:U_ALICE:plain" },
    text: "hi",
    conversationHeader: "You are replying in a thread you started.",
    priorTurns: [{ role: "assistant", text: "Nightly report from Ada" }],
  });
  assert.match(
    states[1]!,
    /Conversation so far:\nYou are replying in a thread you started\.\n\n.*Nightly report from Ada/,
  );
  assert.equal(plain.runtime?.modelId, "gpt-5.5");
  assert.equal((await built.sessions.get(plain.sessionId!))?.personaId, undefined);
  assert.equal(states.length, 2);

  toAda = 0.9;
  const bob = await sysprompt(BOB, { kind: "dm", threadRef: "dm:U_BOB:routed" });
  assert.equal(bob.persona, undefined);
  assert.equal((await built.sessions.get(bob.sessionId))?.personaId, undefined);
  assert.match(bob.reply, /route-ada picked the persona .* can.t use it here/);

  const bea = ok(await personas.create(ALICE, { name: "Bea" }));
  ok(
    await personas.setAccess(ALICE, bea.id, [
      { scopeId: scopeId("personal", ALICE), role: "owner" },
      { scopeId: "channel:C_BEA", role: "read", pinned: true },
    ]),
  );
  const pinned = await sysprompt(ALICE, { kind: "channel", channelRef: "C_BEA", threadRef: "channel:C_BEA:t1" });
  assert.equal(pinned.persona?.id, bea.id);
  assert.match(pinned.reply, /pinned here[\s\S]*PUT \/v1\/sessions\/:id\/persona/);
  const c = { surface: "cron", origin: { kind: "automation" as const }, actor: { externalId: ALICE }, text: "hi" };
  const cron = await built.app.turn({ ...c, conversation: { kind: "dm", threadRef: "cron:1" }, personaId: bea.id });
  assert.equal(cron.persona?.id, bea.id);
  const s = { surface: "slack", actor: { externalId: ALICE }, text: "hi", personaId: bea.id };
  const surfaceOrigin = {
    author: { id: "U_B", account: `persona:${bea.id}`, surface: "slack" as const },
    workspace: "T1",
    audience: "internal" as const,
  };
  const sp = await built.app.turn({ ...s, surfaceOrigin, conversation: { kind: "dm", threadRef: "dm:D_BEA" } });
  assert.equal(sp.persona?.id, bea.id);
  assert.equal((await built.sessions.get(sp.sessionId!))?.personaId, bea.id);
  assert.notEqual(
    (await built.app.turn({ ...s, conversation: { kind: "dm", threadRef: "dm:D_SPOOF" } })).persona?.id,
    bea.id,
  );
});

test("an owner adding a memory bot shares it with the people on the bot's roster there, only while they are", async () => {
  const roster = new Map<string, string[]>();
  let lookups = 0;
  const { built, personas, sysprompt } = setup({
    botRoster: async (who, _id, channels) => {
      lookups++;
      return channels.some((c) => roster.get(c)?.includes(who) === true);
    },
  });
  const ada = ok(
    await personas.create(ALICE, { name: "Ada", access: [{ scopeId: scopeId("personal", BOB), role: "write" }] }),
  );
  const room = { kind: "channel" as const, channelRef: "C_BOT", threadRef: "channel:C_BOT:1" };
  const session = (await built.sessions.get((await sysprompt(ALICE, room)).sessionId))!;
  const channels = ["C_BOT", "C_OPS"].map((channelId) => ({ channelId, name: channelId, isPrivate: false }));
  const directoryHas = (ops: string[]) =>
    built.directory.replaceChannels(channels, [
      { channelId: "C_BOT", principalId: CAROL },
      ...ops.map((principalId) => ({ channelId: "C_OPS", principalId })),
    ]);
  await directoryHas([CAROL]);
  roster.set("C_BOT", [ALICE, BOB, CAROL]);
  await built.slackCore.shareChannel!(testTenant, ALICE, ada.id, "C_BOT");
  assert.equal(lookups, 0);
  await built.featureFlags.setEnabled("bot_memory", scopeId("persona", ada.id), true, ALICE);
  await personas.adopt(session, ada.id);
  await built.slackCore.shareChannel!(testTenant, BOB, ada.id, "C_BOT");
  ok(await personas.assign(BOB, session, ada.id, undefined, testTenant));
  roster.set("C_BOT", [CAROL]);
  await built.slackCore.shareChannel!(testTenant, ALICE, ada.id, "C_BOT");
  ok(await personas.assign(ALICE, session, ada.id, undefined, testTenant));
  roster.set("C_BOT", [ALICE, BOB, CAROL]);
  assert.equal(await personas.role(CAROL, ada.id), null);
  ok(await personas.assign(ALICE, session, ada.id, undefined, testTenant));
  assert.equal(await personas.role(CAROL, ada.id), "read");
  assert.equal(await personas.role(BOB, ada.id), "write");
  assert.equal((await personas.update(CAROL, ada.id, { name: "Eve" })).status, "forbidden");
  const here = scopeId("channel", "C_BOT");
  assert.equal(await botPageRole(personas, CAROL, ada.id, here), "read");
  assert.equal(await botPageRole(personas, BOB, ada.id, here), "write");
  assert.equal(await botPageRole(personas, CAROL, ada.id, scopeId("channel", "C_OPS")), null);
  await built.memoryPages
    .forTenant(testTenant)
    .create(
      scopeId("persona", ada.id),
      { name: "Orientation", description: "When orientation runs", type: "project", body: "Tuesdays" },
      { actorId: ALICE, source: "tool" },
    );
  assert.match((await sysprompt(CAROL, room)).reply, /\(orientation\)/);
  roster.set("C_BOT", [ALICE, BOB]);
  assert.equal(await personas.role(CAROL, ada.id), null, "leaving the channel ends access");
  assert.equal(await botPageRole(personas, CAROL, ada.id, here), null);
  assert.doesNotMatch((await sysprompt(CAROL, room)).reply, /\(orientation\)/);
  roster.set("C_BOT", [ALICE, BOB, CAROL]);
  const access = ok(await personas.detail(ALICE, ada.id)).access.map(({ scopeId, role }) => ({ scopeId, role }));
  assert.ok(!access.some((a) => a.scopeId === here), "automatic grants never enter the explicit ACL");
  const credential = await built.keychain!.save({
    ownerId: ALICE,
    service: "acme",
    secret: "example",
    envKey: "ACME_TOKEN",
  });
  const grant = ok(await personas.attachCredential(ALICE, ada.id, credential.id));
  assert.equal(await personas.role(CAROL, ada.id), null);
  assert.equal(await botPageRole(personas, CAROL, ada.id, here), null);
  assert.deepEqual(ok(await personas.list(CAROL)), []);
  assert.deepEqual(await personas.summaries(testTenant, CAROL), []);
  assert.equal(await personas.role(BOB, ada.id), "write");
  ok(await personas.detachCredential(ALICE, ada.id, grant.grantId, () => {}));
  assert.equal(await personas.role(CAROL, ada.id), "read");
  lookups = 0;
  await built.featureFlags.setEnabled("bot_memory", scopeId("persona", ada.id), false, ALICE);
  assert.equal(await personas.role(CAROL, ada.id, here), null);
  assert.deepEqual(ok(await personas.list(CAROL)), []);
  assert.equal(await personas.role(BOB, ada.id), "write");
  ok(await personas.setAccess(ALICE, ada.id, [...access, { scopeId: "channel:C_OPS", role: "read" }]));
  assert.equal(await personas.role(CAROL, ada.id), "read");
  assert.equal(lookups, 0);
  roster.delete("C_BOT");
  await built.featureFlags.setEnabled("bot_memory", scopeId("persona", ada.id), true, ALICE);
  assert.equal(await personas.role(CAROL, ada.id), "read", "an explicit share outlives the bot's removal");
  await directoryHas([]);
  assert.equal(await personas.role(CAROL, ada.id), null, "removing the bot ends the automatic share");
});

test("clearing or replacing a channel assignment ends only the share made by that assignment", async () => {
  const { built, personas, sysprompt } = setup({ botRoster: async () => true });
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  const bea = ok(await personas.create(ALICE, { name: "Bea" }));
  await built.featureFlags.setEnabled("bot_memory", scopeId("persona", ada.id), true, ALICE);
  const room = { kind: "channel" as const, channelRef: "C_BOT", threadRef: "channel:C_BOT:1" };
  const session = (await built.sessions.get((await sysprompt(ALICE, room)).sessionId))!;
  const assign = async (id: string | null) => ok(await personas.assign(ALICE, session, id, undefined, testTenant));
  await assign(ada.id);
  assert.equal(await personas.role(CAROL, ada.id), "read");
  await assign(null);
  assert.equal(await personas.role(CAROL, ada.id), null);
  await assign(ada.id);
  await assign(bea.id);
  assert.equal(await personas.role(CAROL, ada.id), null);
  await assign(ada.id);
  await built.slackCore.shareChannel!(testTenant, ALICE, ada.id, "C_BOT");
  await assign(null);
  assert.equal(await personas.role(CAROL, ada.id), "read");
});

test("roster members see every shared bot without per-bot database queries", async (t) => {
  const { built, personas } = setup({ botRoster: async () => true });
  const share = async (name: string) => {
    const { id } = ok(await personas.create(ALICE, { name }));
    await built.featureFlags.setEnabled("bot_memory", scopeId("persona", id), true, ALICE);
    await built.slackCore.shareChannel!(testTenant, ALICE, id, "C_LAB");
  };
  await share("Ada");
  const { mock } = t.mock.method(pg.Client.prototype, "query");
  const queries = async (names: string[]) => {
    mock.resetCalls();
    assert.deepEqual(
      ok(await personas.list(CAROL)).map((p) => p.name),
      names,
    );
    assert.deepEqual(
      (await personas.summaries(testTenant, CAROL)).map((p) => p.name),
      names,
    );
    const reads = mock.calls.filter(({ arguments: [query] }) => {
      const sql = typeof query === "string" ? query : (query as { text?: string }).text;
      return sql?.includes("persona_") || sql?.includes("FROM personas") || sql?.includes("feature_flags");
    });
    assert.ok(reads.length > 0);
    return reads.length;
  };
  await queries(["Ada"]);
  const one = await queries(["Ada"]);
  await share("Bea");
  await queries(["Ada", "Bea"]);
  assert.equal(await queries(["Ada", "Bea"]), one);
});

test("an unshared bot DM only notifies an owner after the sender requests access", async () => {
  const { built, personas } = setup();
  const { id } = ok(await personas.create(ALICE, { name: "Ada" }));
  const core = built.slackCore;
  const actor = { externalId: BOB };
  const channel = "D1";
  let post: any;
  const client = { chat: { postMessage: async (msg: any) => (post = msg), update: async () => {} } };
  const transport = createSlackTurnTransport({
    client,
    kind: "dm",
    blobs: core,
    channel,
    userId: BOB,
    threadTs: undefined,
    triggerTs: "1",
    reactable: () => new Set(),
    appPersonaId: id,
    offerAccess: (bot) => core.personaAccess(bot, actor, "offer"),
  });
  const dm = () =>
    runSurfaceTurn({ label: "slack", flow: createTurnFlow(core, "slack") }, transport, {
      kind: "dm",
      trigger: "1",
      where: channel,
      ackEmoji: { candidates: () => [], pick: async () => undefined },
      prepare: async () => ({
        actor,
        text: "private content",
        personaId: id,
        conversation: { kind: "dm", threadRef: "dm:D1" },
        surfaceOrigin: {
          author: { id: BOB, account: `persona:${id}`, surface: "slack" },
          workspace: "T1",
          audience: "internal",
        },
      }),
    });
  await dm();
  assert.doesNotMatch(post.text, /request access/);
  await built.featureFlags.setEnabled("bot_memory", scopeId("persona", id), true, ALICE);
  await dm();
  assert.equal(post.text, "Sorry, Ada isn’t shared with you. Would you like me to request access for you?");
  const action = post.blocks[1].elements[0];
  let handler!: (args: any) => Promise<void>;
  const directory = { classifyActor: async () => actor } as never;
  registerBotAccessAction({ action: (_, fn) => (handler = fn) }, { core, directory, personaId: id });
  const click = (user: string) =>
    handler({
      ack: async () => {},
      action,
      client,
      body: { user: { id: user }, channel: { id: channel }, message: { ts: "1.1" } },
    });
  await click(CAROL);
  assert.deepEqual(await built.deliveries.pending("principal"), []);
  await click(BOB);
  await click(BOB);
  const requests = await built.deliveries.pending("principal");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.destination.target, ALICE);
  assert.match(requests[0]!.text, /U_BOB.*Ada/);
  assert.doesNotMatch(requests[0]!.text, /private content/);
  assert.equal(await personas.role(BOB, id), null);
  assert.equal(await built.sessions.getByThread("dm:D1"), null);
});

test("a channel's grant follows its members, and a persona's own Slack app answers nobody else", async () => {
  const { built, personas } = setup({
    botRoster: async (who, _id, channels) => channels.includes("C_LAB") && [ALICE, CAROL].includes(who),
  });
  await storeChannels(built.directory, [publicRoom("C_LAB", "lab")], [channelPair("C_LAB", CAROL)]);
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  await built.featureFlags.setEnabled("bot_memory", scopeId("persona", ada.id), true, ALICE);
  await built.slackCore.shareChannel!(testTenant, ALICE, ada.id, "C_LAB");
  const author = { id: "U_ADA", account: `persona:${ada.id}`, surface: "slack" as const };
  const origin = { surfaceOrigin: { author, workspace: "T1", audience: "internal" as const }, personaId: ada.id };
  const dm = (who: string, extra: TurnExtra = {}) => {
    const conversation = { kind: "dm" as const, threadRef: `dm:D_${who}` };
    return built.app.turn({
      surface: "slack",
      actor: { externalId: who },
      text: "hi",
      conversation,
      ...origin,
      ...extra,
    });
  };
  assert.equal((await dm(CAROL)).persona?.id, ada.id);
  assert.equal(await personas.role(CAROL, ada.id), "read");
  const refused = await dm(BOB);
  assert.deepEqual([refused.status, refused.refusalKind], ["refused", "persona_access"]);
  assert.equal(await built.sessions.getByThread(`dm:D_${BOB}`), null);
  for (const again of [{ botActor: true as const }, { spawned: true }])
    assert.equal((await dm(BOB, again)).refusalKind, "persona_access");
  const click = { approval: { requestId: "none", approved: true } };
  assert.equal((await dm(BOB, click)).refusalKind, "persona_access");
  const stop = { text: "stop", origin: { kind: "human" as const } };
  assert.equal((await dm(BOB, stop)).refusalKind, "persona_access");
  await holdThread(built.runs, `dm:D_${BOB}`);
  assert.equal((await dm(BOB, stop)).stopped, true);
  const followUp = (who: string, channel: string, through: TurnExtra = {}) =>
    dm(who, { conversation: { kind: "channel", threadRef: `ch:${channel}:1.0` }, text: "and then?", ...through });
  assert.deepEqual(
    [
      (await followUp(CAROL, "C_LAB")).persona?.id,
      (await followUp(CAROL, "C_OPS")).persona?.id,
      (await followUp(BOB, "C_OPS")).refusalKind,
      (await followUp(BOB, "C_OPS", { surfaceOrigin: undefined, personaId: undefined })).refusalKind,
    ],
    [ada.id, ada.id, "persona_access", undefined],
    "a thread reply reaching the persona's app is answered for people the persona is shared with, in any channel, and the shared bot answers anyone",
  );
});

test("in a thread two of the deployment's Slack apps share, a persona taken on from its own app is worn only on that app", async () => {
  const { built, personas } = setup();
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  const own = `persona:${ada.id}`;
  const worn = async (threadRef: string, apps: string[]) => {
    const out: (string | null)[] = [];
    for (const account of apps) {
      const author = { id: "U_APP", account, surface: "slack" as const };
      const turn = await built.app.turn({
        surface: "slack",
        actor: { externalId: ALICE },
        text: "hi",
        conversation: { kind: "channel", threadRef },
        surfaceOrigin: { author, workspace: "T1", audience: "internal" },
        ...(account === own ? { personaId: ada.id } : {}),
      });
      out.push(turn.persona?.id ?? null);
    }
    return out;
  };
  assert.deepEqual(await worn("ch:C1:1.0", ["default", own, "default"]), [null, ada.id, null]);
  assert.deepEqual(await worn("ch:C1:2.0", [own, "default", own]), [ada.id, null, ada.id]);
  await built.sessions.setPersona((await built.sessions.getByThread("ch:C1:1.0"))!.id, ada.id);
  assert.deepEqual(await worn("ch:C1:1.0", ["default", own]), [ada.id, ada.id]);
  const bea = ok(await personas.create(ALICE, { name: "Bea" }));
  await built.sessions.setPersona((await built.sessions.getByThread("ch:C1:2.0"))!.id, bea.id);
  assert.deepEqual(await worn("ch:C1:2.0", ["default"]), [bea.id], "a persona chosen another way is worn on every app");
});

test("wildcard persona turn_start rule offers only personas the sender can use in that scope", async () => {
  const offered: Record<string, string>[] = [];
  const decisionBackend: DecisionBackend = {
    async choose({ questions }) {
      const opts = questions["route-any"]!.options;
      offered.push(opts);
      const pick = Object.keys(opts).filter((k) => k !== "keep")[offered.length === 2 ? 1 : 0]!;
      return { "route-any": Object.fromEntries(Object.keys(opts).map((k) => [k, k === pick ? 0.9 : 0.1])) };
    },
  };
  const { built, personas, sysprompt } = setup({ decisionBackend });
  const ada = ok(await personas.create(ALICE, { name: "Ada", description: "Haiku" }));
  const bea = ok(await personas.create(ALICE, { name: "Bea" }));
  const grants = [
    { scopeId: scopeId("personal", ALICE), role: "owner" },
    { scopeId: "channel:C_DYN", role: "read" },
  ];
  ok(await personas.setAccess(ALICE, bea.id, grants));
  const by = { actorId: ALICE };
  await built.decisions!.saveProvider(testTenant, { id: "gw", protocol: "chat-completions" }, by);
  const options = {
    keep: { description: "No", action: "keep" as const },
    any: { description: "Any", action: "use_persona" as const, persona: "*" },
  };
  const model = { provider: "gw", model: "example/decision-model" };
  await built.decisions!.saveRule(
    testTenant,
    { id: "route-any", hook: "turn_start", question: "Pick", options, model, mode: "enforce", onError: "keep" },
    by,
  );
  const dm = await sysprompt(ALICE, { kind: "dm", threadRef: "dm:U_ALICE:dyn" });
  assert.deepEqual(offered[0], { keep: "No", p1: "Ada: Haiku", p2: "Bea" });
  assert.equal((await built.sessions.get(dm.sessionId))?.personaId, ada.id);
  assert.match((await sysprompt(ALICE, { kind: "dm", threadRef: "dm:U_ALICE:dyn" })).reply, /routed.*persona Bea/);
  assert.equal((await built.sessions.get(dm.sessionId))?.personaId, bea.id);
  const bobDm = await sysprompt(BOB, { kind: "dm", threadRef: "dm:U_BOB:dyn" });
  assert.equal(offered.length, 2);
  assert.equal((await built.sessions.get(bobDm.sessionId))?.personaId, undefined);
  const bobCh = await sysprompt(BOB, { kind: "channel", channelRef: "C_DYN", threadRef: "channel:C_DYN:t1" });
  assert.deepEqual(offered[2], { keep: "No", p1: "Bea" });
  assert.equal((await built.sessions.get(bobCh.sessionId))?.personaId, bea.id);
});

function suggesting(reply: () => Promise<string | undefined>) {
  return setup({ agent: { ...createMockAgent(), oneShot: reply } });
}

test("a brief suggests a name, description and emoji, and anything the model gets wrong falls back", async () => {
  let reply = JSON.stringify({ name: "Inbox Triage", description: "Sorts my inbox each morning", emoji: "📥" });
  const { built } = suggesting(async () => reply);
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  try {
    const suggest = async (brief: unknown) => {
      const r = await fetch(`http://localhost:${(server.address() as AddressInfo).port}/v1/personas/suggest`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ principalId: ALICE, brief }),
      });
      return [r.status, await r.json()];
    };
    const brief = "Summarize my email every morning";
    const icon = (value: string) => ({ kind: "emoji", value });
    assert.deepEqual(await suggest(brief), [
      200,
      { name: "Inbox Triage", description: "Sorts my inbox each morning", icon: icon("📥") },
    ]);
    reply = JSON.stringify({ name: "Mailman", emoji: "🤖" });
    assert.deepEqual(await suggest(brief), [200, { name: "Mailman", description: brief, icon: icon("📬") }]);
    reply = "Sure! Here you go.";
    assert.deepEqual(await suggest(brief), [
      200,
      { name: "Summarize Email Every", description: brief, icon: icon("📬") },
    ]);
    assert.equal((await suggest(" "))[0], 400);
    assert.equal((await suggest("x".repeat(4001)))[0], 400);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("a persona created without an icon gets one picked, and a model outage never blocks creation", async () => {
  let outage = false;
  const { personas } = suggesting(async () => {
    if (outage) throw new Error("gateway down");
    return JSON.stringify({ emoji: "🧭" });
  });
  assert.deepEqual(ok(await personas.create(ALICE, { name: "Ada" })).icon, { kind: "emoji", value: "🧭" });
  const chosen = { kind: "emoji", value: "🎨" } as const;
  assert.deepEqual(ok(await personas.create(ALICE, { name: "Bea", icon: chosen })).icon, chosen);
  outage = true;
  const cal = ok(await personas.create(ALICE, { name: "Cal", description: "Books my meetings" }));
  assert.deepEqual(cal.icon, { kind: "emoji", value: "📅" });
});

test("the icon backfill fills only personas that never had an icon, once", async () => {
  const databaseUrl = testMigratedDatabaseUrl();
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "personas-")), databaseUrl }), {
    agent: { ...createMockAgent(), oneShot: async () => JSON.stringify({ emoji: "🧭" }) },
  });
  const personas = built.app.personas!;
  const store = createPostgresPersonaStore(databaseUrl);
  const owner = scopeId("personal", ALICE);
  const bare = await store.create({ name: "Bare" }, [{ scopeId: owner, role: "owner" }], ALICE);
  const cleared = ok(await personas.create(ALICE, { name: "Cleared" }));
  ok(await personas.update(ALICE, cleared.id, { icon: null }));
  assert.equal(await personas.fillMissingIcons(testTenant), 1);
  assert.equal(await personas.fillMissingIcons(testTenant), 0);
  assert.deepEqual((await store.get(bare.id))?.icon, { kind: "emoji", value: "🧭" });
  assert.equal((await store.get(cleared.id))?.icon, undefined);
  assert.equal(await store.fillIcon(testTenant, bare.id, { kind: "emoji", value: "🎨" }), false);
});

test("GET /v1/personas/:id resolves UUID personal scopes from directory and stored user names in one batch", async () => {
  const { built, personas } = setup();
  await seedMembers(
    built.app,
    [{ principalId: "ada@example.com", slackId: ALICE, displayName: "Ada Lovelace", type: "internal" }],
    Date.now(),
  );
  await seedChannels(built.app, [testChannel("C_DES", "design")], [], Date.now());
  await built.users.setDisplayName(BOB, "Blair Reeves");
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  ok(
    await personas.setAccess(ALICE, ada.id, [
      { scopeId: scopeId("personal", ALICE), role: "owner" },
      { scopeId: scopeId("personal", BOB), role: "write" },
      { scopeId: scopeId("personal", CAROL), role: "read" },
      { scopeId: "channel:C_DES", role: "read" },
    ]),
  );
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  try {
    const base = `http://localhost:${(server.address() as AddressInfo).port}`;
    const r = await fetch(`${base}/v1/personas/${ada.id}?principalId=${ALICE}`);
    const { persona } = (await r.json()) as { persona: { access: Array<{ scopeId: string; label?: string }> } };
    const byScope = new Map(persona.access.map((entry) => [entry.scopeId, entry.label]));
    assert.equal(byScope.get(scopeId("personal", ALICE)), "Ada Lovelace");
    assert.equal(byScope.get(scopeId("personal", BOB)), "Blair Reeves");
    assert.equal(byScope.get(scopeId("personal", CAROL)), undefined);
    assert.equal(byScope.get("channel:C_DES"), "#design");
    const putRes = await fetch(`${base}/v1/personas/${ada.id}/access`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        principalId: ALICE,
        access: [
          { scopeId: scopeId("personal", ALICE), role: "owner" },
          { scopeId: scopeId("personal", BOB), role: "write" },
          { scopeId: "channel:C_DES", role: "read" },
        ],
      }),
    });
    const putBody = (await putRes.json()) as { access: Array<{ scopeId: string; label?: string }> };
    const putMap = new Map(putBody.access.map((entry) => [entry.scopeId, entry.label]));
    assert.equal(putMap.get(scopeId("personal", ALICE)), "Ada Lovelace");
    assert.equal(putMap.get(scopeId("personal", BOB)), "Blair Reeves");
    assert.equal(putMap.get("channel:C_DES"), "#design");
    const slRes = await fetch(
      `${base}/v1/scope-labels?principalId=${ALICE}&scope=personal:Ada@Example.com&scope=personal:${ALICE}&scope=personal:ghost-never-seen`,
    );
    assert.equal(slRes.status, 200);
    const slBody = (await slRes.json()) as { labels: Record<string, string>; names: Record<string, string> };
    assert.equal(slBody.names["personal:Ada@Example.com"], "Ada Lovelace");
    assert.equal(slBody.names[`personal:${ALICE}`], "Ada Lovelace");
    assert.equal(await built.users.get("ghost-never-seen"), null);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("POST /v1/personas creates access + private Slack channel + team invites + pin atomically, and directory lists teams", async () => {
  const { built } = setup();
  await built.featureFlags.setEnabled("team_scopes", scopeId("org", orgId()), true, "admin");
  await built.teams!.apply(
    testTenant,
    { id: "ops", name: "Ops", addMembers: ["bob@acme.test", "nols@acme.test", "former@acme.test"] },
    ALICE,
  );
  await seedMembers(built.app, [
    { principalId: ALICE, displayName: "Alice", type: "internal", slackId: "U_ALICE_01" },
    { principalId: "bob@acme.test", displayName: "Bob", type: "internal", slackId: "U_BOB_0001" },
    testMember("nols@acme.test", "Nols"),
    { principalId: "former@acme.test", displayName: "Former", type: "internal", slackId: "U_FORMER_1" },
  ]);
  await built.identity.deactivate("former@acme.test");
  await seedChannels(
    built.app,
    [publicRoom("C_PUB", "general"), privateRoom("C_PRIV", "secret")],
    [channelPair("C_PUB", ALICE), channelPair("C_PRIV", ALICE)],
    Date.now(),
  );

  const slackCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  const refreshForces: Array<boolean | undefined> = [];
  const realRefresh = built.identity.refresh.bind(built.identity);
  let nameTaken = false;
  const server = createInsecureTestServer(built.app, {
    ...testCore(built),
    identity: {
      ...built.identity,
      refresh: (force?: boolean) => {
        refreshForces.push(force);
        return realRefresh(force);
      },
    },
    slackEnvBotToken: "synthetic-slack-bot-token",
    slackEnvTenant: TEST_TENANT,
    slackWebClient: () => ({
      apiCall: async (method: string, payload?: Record<string, unknown>) => {
        slackCalls.push({ method, payload: payload ?? {} });
        if (method === "conversations.create") {
          if (nameTaken) return { ok: false, error: "name_taken" };
          return {
            ok: true,
            channel: { id: "C_NEW_1", name: String(payload?.name), is_private: Boolean(payload?.is_private) },
          };
        }
        if (method === "conversations.invite") return { ok: true };
        return { ok: true };
      },
    }),
  });
  server.listen(0);
  const url = (path: string) => `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
  const req = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(url(path), {
      method,
      headers: { "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  try {
    const listedTeams = await req("GET", `/v1/directory/teams?principalId=${ALICE}`);
    assert.equal(listedTeams.status, 200);
    assert.deepEqual(listedTeams.json.teams, [{ id: "ops", scopeId: "team:ops", name: "Ops", memberCount: 3 }]);
    const aliceMemberTeams = await req("GET", `/v1/directory/teams?principalId=${ALICE}&member=1`);
    assert.equal(aliceMemberTeams.status, 200);
    assert.deepEqual(aliceMemberTeams.json.teams, []);
    const bobMemberTeams = await req("GET", "/v1/directory/teams?principalId=bob@acme.test&member=1");
    assert.equal(bobMemberTeams.status, 200);
    assert.deepEqual(bobMemberTeams.json.teams, [{ id: "ops", scopeId: "team:ops", name: "Ops", memberCount: 3 }]);

    const badAccess = await req("POST", "/v1/personas", {
      principalId: ALICE,
      name: "Bad",
      access: [{ scopeId: "channel:C_PUB", role: "write" }],
    });
    assert.equal(badAccess.status, 400);
    assert.equal(slackCalls.length, 0);

    nameTaken = true;
    const taken = await req("POST", "/v1/personas", {
      principalId: ALICE,
      name: "Support Desk",
      access: [{ scopeId: "team:ops", role: "write" }],
      slack: { createChannel: { name: "Support Desk" } },
    });
    assert.equal(taken.status, 400);
    assert.equal(taken.json.error, "slack_channel_exists");
    assert.equal(((await built.app.personas!.list(ALICE)) as { value: unknown[] }).value.length, 0);
    nameTaken = false;

    const created = await req("POST", "/v1/personas", {
      principalId: ALICE,
      name: "Support Desk",
      instructions: "",
      access: [{ scopeId: "team:ops", role: "write" }],
      slack: { createChannel: { name: "Support Desk" } },
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.deepEqual(created.json.slackChannel, {
      channelId: "C_NEW_1",
      name: "support-desk",
      isPrivate: true,
      invited: 2,
    });
    assert.match(String(created.json.slackWarning), /1 person has no linked Slack account/);
    const createCall = slackCalls.find((c) => c.method === "conversations.create" && c.payload.is_private === true);
    assert.ok(createCall);
    assert.ok(refreshForces.includes(true));
    const inviteCall = slackCalls.find((c) => c.method === "conversations.invite");
    assert.equal(inviteCall?.payload.force, true);
    assert.deepEqual(String(inviteCall?.payload.users).split(",").sort(), ["U_ALICE_01", "U_BOB_0001"]);

    const personaId = (created.json.persona as { id: string }).id;
    assert.equal((await built.app.channelMemberships(["C_NEW_1"], ALICE)).get("C_NEW_1")?.member, false);
    assert.equal((await built.directory.channelsByIds(testTenant, ["C_NEW_1"])).get("C_NEW_1")?.name, "support-desk");
    await seedChannels(
      built.app,
      [privateRoom("C_NEW_1", "support-desk")],
      [channelPair("C_NEW_1", ALICE)],
      Date.now() + 1000,
      ["C_NEW_1"],
      [],
      true,
    );
    const detail = await req("GET", `/v1/personas/${personaId}?principalId=${ALICE}`);
    const grants = (
      detail.json.persona as { access: Array<{ scopeId: string; role: string; label?: string; pinned?: boolean }> }
    ).access;
    assert.deepEqual(
      grants.map((g) => [g.scopeId, g.role, g.label, Boolean(g.pinned)]),
      [
        [scopeId("personal", ALICE), "owner", "Alice", false],
        ["team:ops", "write", "Ops", false],
        ["channel:C_NEW_1", "read", "#support-desk", true],
      ],
    );

    const bobAll = await req("GET", `/v1/directory/channels?principalId=${BOB}`);
    assert.equal(bobAll.status, 200);
    assert.ok((bobAll.json.channels as Array<{ channelId: string }>).some((c) => c.channelId === "C_PUB"));
    const bobMember = await req("GET", `/v1/directory/channels?principalId=${BOB}&member=1`);
    assert.equal(bobMember.status, 200);
    assert.deepEqual(bobMember.json.channels, []);

    const demotedCreator = await req("POST", "/v1/personas", {
      principalId: ALICE,
      name: "Ownerless",
      access: [
        { scopeId: scopeId("personal", ALICE), role: "read" },
        { scopeId: "team:ghost", role: "owner" },
      ],
    });
    assert.equal(demotedCreator.status, 400);

    const rawOwner = await req("POST", "/v1/personas", {
      principalId: ALICE,
      name: "AliasOwner",
      access: [{ scopeId: `personal:${ALICE}`, role: "owner" }],
    });
    assert.equal(rawOwner.status, 201, JSON.stringify(rawOwner.json));
    const rawOwnerDetail = await req(
      "GET",
      `/v1/personas/${(rawOwner.json.persona as { id: string }).id}?principalId=${ALICE}`,
    );
    assert.equal(rawOwnerDetail.status, 200);
    assert.equal((rawOwnerDetail.json.persona as { role: string }).role, "owner");

    const nonMemberPriv = await req("POST", "/v1/personas", {
      principalId: BOB,
      name: "Intruder",
      access: [{ scopeId: "channel:C_PRIV", role: "read", pinned: true }],
    });
    assert.equal(nonMemberPriv.status, 403);

    const nonMemberPub = await req("POST", "/v1/personas", {
      principalId: BOB,
      name: "IntruderPub",
      access: [{ scopeId: "channel:C_PUB", role: "read", pinned: true }],
    });
    assert.equal(nonMemberPub.status, 403);

    const nonMemberGroup = await req("POST", "/v1/personas", {
      principalId: BOB,
      name: "IntruderGroup",
      access: [{ scopeId: "group:G_SECRET", role: "read", pinned: true }],
    });
    assert.equal(nonMemberGroup.status, 403);

    const nonMemberGroupPut = await req("PUT", `/v1/personas/${personaId}/access`, {
      principalId: ALICE,
      access: [
        { scopeId: scopeId("personal", ALICE), role: "owner" },
        { scopeId: "group:G_SECRET", role: "read", pinned: true },
      ],
    });
    assert.equal(nonMemberGroupPut.status, 403);

    const emptySlack = await req("POST", "/v1/personas", {
      principalId: ALICE,
      name: "EmptySlack",
      slack: {},
    });
    assert.equal(emptySlack.status, 400);

    const overlongSlug = await req("POST", "/v1/personas", {
      principalId: ALICE,
      name: "Overlong",
      slack: { createChannel: { name: "a".repeat(81) } },
    });
    assert.equal(overlongSlug.status, 400);

    const callsBeforePinConflict = slackCalls.length;
    const existingPinWithCreate = await req("POST", "/v1/personas", {
      principalId: ALICE,
      name: "DupPinCreate",
      access: [{ scopeId: "channel:C_NEW_1", role: "read", pinned: true }],
      slack: { createChannel: { name: "should-not-burn" } },
    });
    assert.equal(existingPinWithCreate.status, 400);
    assert.equal(slackCalls.length, callsBeforePinConflict);

    const existingPin = await req("POST", "/v1/personas", {
      principalId: ALICE,
      name: "DupPin",
      access: [{ scopeId: "channel:C_NEW_1", role: "read", pinned: true }],
    });
    assert.equal(existingPin.status, 400);

    const linked = await req("POST", "/v1/personas", {
      principalId: ALICE,
      name: "General Helper",
      access: [{ scopeId: "channel:C_PUB", role: "read", pinned: true }],
    });
    assert.equal(linked.status, 201, JSON.stringify(linked.json));
    const linkedId = (linked.json.persona as { id: string }).id;
    const linkedDetail = await req("GET", `/v1/personas/${linkedId}?principalId=${ALICE}`);
    assert.ok(
      (
        linkedDetail.json.persona as {
          access: Array<{ scopeId: string; role: string; pinned?: boolean; label?: string }>;
        }
      ).access.some(
        (g) => g.scopeId === "channel:C_PUB" && g.role === "read" && g.pinned === true && g.label === "#general",
      ),
    );
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("public Slack channel or org share with an attached personal credential requires explicit blast-radius confirmation", async () => {
  const { built, personas } = setup();
  await built.config.setBranding(scopeId("org", orgId()), { orgName: "Acme" });
  await seedChannels(
    built.app,
    [
      publicRoom("C_PUB", "eng-launch"),
      privateRoom("C_PRIV", "founders-only"),
      { channelId: "C_EXT_PRIV", name: "partner-deal", isPrivate: true, isExternal: true },
    ],
    [channelPair("C_PUB", ALICE), channelPair("C_PRIV", ALICE), channelPair("C_EXT_PRIV", ALICE)],
    Date.now(),
  );
  const cred = await built.keychain!.save({ ownerId: ALICE, service: "github", secret: "tok", envKey: "GH_TOKEN" });
  const botWithCred = ok(await personas.create(ALICE, { name: "Ops Bot" }));
  ok(await personas.attachCredential(ALICE, botWithCred.id, cred.id));
  const publicBot = ok(
    await personas.create(ALICE, {
      name: "Public Bot",
      access: [{ scopeId: "channel:C_PUB", role: "read" }],
    }),
  );

  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  const req = async (method: string, path: string, body: unknown) => {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  try {
    const privOk = await req("PUT", `/v1/personas/${botWithCred.id}/access`, {
      principalId: ALICE,
      access: [
        { scopeId: scopeId("personal", ALICE), role: "owner" },
        { scopeId: "channel:C_PRIV", role: "read" },
      ],
    });
    assert.equal(privOk.status, 200);

    const botShare = await req("PUT", `/v1/personas/${botWithCred.id}/access`, {
      principalId: ALICE,
      access: [
        { scopeId: `personal:${ALICE}`, role: "owner" },
        { scopeId: `persona:${publicBot.id}`, role: "read" },
      ],
    });
    assert.equal(botShare.status, 200);
    const unknownPrivacyBlocked = await req("PUT", `/v1/personas/${botWithCred.id}/access`, {
      principalId: ALICE,
      access: [
        { scopeId: scopeId("personal", ALICE), role: "owner" },
        { scopeId: "channel:C_UNSYNCED", role: "read" },
      ],
    });
    assert.equal(unknownPrivacyBlocked.status, 409);
    assert.equal(unknownPrivacyBlocked.json.error, "confirm_credential_exposure");
    assert.match(String(unknownPrivacyBlocked.json.message), /unverified channel #C_UNSYNCED/);

    const extBlocked = await req("PUT", `/v1/personas/${botWithCred.id}/access`, {
      principalId: ALICE,
      access: [
        { scopeId: scopeId("personal", ALICE), role: "owner" },
        { scopeId: "channel:C_EXT_PRIV", role: "read" },
      ],
    });
    assert.equal(extBlocked.status, 409);
    assert.equal(extBlocked.json.error, "confirm_credential_exposure");
    assert.equal(
      extBlocked.json.message,
      "People outside Acme in #partner-deal can use your github credential through Ops Bot.",
    );

    const pubBlocked = await req("PUT", `/v1/personas/${botWithCred.id}/access`, {
      principalId: ALICE,
      access: [
        { scopeId: scopeId("personal", ALICE), role: "owner" },
        { scopeId: "channel:C_PUB", role: "read" },
      ],
    });
    assert.equal(pubBlocked.status, 409);
    assert.equal(pubBlocked.json.error, "confirm_credential_exposure");
    assert.equal(
      pubBlocked.json.message,
      "Anyone in Acme can join #eng-launch and use your github credential through Ops Bot.",
    );

    const pubConfirmed = await req("PUT", `/v1/personas/${botWithCred.id}/access`, {
      principalId: ALICE,
      confirmPublicCredentialAccess: true,
      access: [
        { scopeId: scopeId("personal", ALICE), role: "owner" },
        { scopeId: "channel:C_PUB", role: "read" },
      ],
    });
    assert.equal(pubConfirmed.status, 200);

    const attachBlocked = await req("POST", `/v1/personas/${publicBot.id}/credentials`, {
      principalId: ALICE,
      credentialId: cred.id,
    });
    assert.equal(attachBlocked.status, 409);
    assert.equal(attachBlocked.json.error, "confirm_credential_exposure");
    assert.equal(
      attachBlocked.json.message,
      "Anyone in Acme can join #eng-launch and use your github credential through Public Bot.",
    );

    const attachConfirmed = await req("POST", `/v1/personas/${publicBot.id}/credentials`, {
      principalId: ALICE,
      credentialId: cred.id,
      confirmPublicCredentialAccess: true,
    });
    assert.equal(attachConfirmed.status, 200);

    const raceBot = ok(await personas.create(ALICE, { name: "Race Bot" }));
    const [raceShare, raceAttach] = await Promise.all([
      req("PUT", `/v1/personas/${raceBot.id}/access`, {
        principalId: ALICE,
        access: [
          { scopeId: scopeId("personal", ALICE), role: "owner" },
          { scopeId: scopeId("org", orgId()), role: "read" },
        ],
      }),
      req("POST", `/v1/personas/${raceBot.id}/credentials`, {
        principalId: ALICE,
        credentialId: cred.id,
      }),
    ]);
    assert.deepEqual(
      [raceShare.status, raceAttach.status].sort((a, b) => a - b),
      [200, 409],
    );
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("persona store read queries ignore non-use roles while access keeps them", async () => {
  const url = testMigratedDatabaseUrl();
  const [store, owner] = [createPostgresPersonaStore(url), createPgPool(ownerUrl(url).toString())];
  const [ada, writer, bob] = [scopeId("personal", ALICE), scopeId("personal", "U_WRITER"), scopeId("personal", BOB)];
  const [cUse, cAsk, gAsk] = [scopeId("channel", "C_USE"), scopeId("channel", "C_ASK"), scopeId("group", "G_ASK")];
  try {
    const p = await store.create(
      { name: "Ada" },
      [
        { scopeId: ada, role: "owner" },
        { scopeId: writer, role: "write" },
        { scopeId: cUse, role: "read", pinned: true },
      ],
      ALICE,
    );
    await owner.q("ALTER TABLE persona_access DROP CONSTRAINT persona_access_role_check");
    await owner.q(
      `INSERT INTO persona_access (persona_id, grantee_scope_id, role, pinned, granted_by)
       SELECT $1, s, 'ask', pin, (SELECT id FROM users LIMIT 1)
       FROM UNNEST($2::text[], $3::boolean[]) AS t(s, pin)`,
      [p.id, [bob, cAsk, gAsk], [false, true, false]],
    );
    assert.deepEqual(await store.roles([bob, cAsk, gAsk]), new Map());
    assert.deepEqual(await store.roles([bob, cAsk], p.id), new Map());
    assert.deepEqual(await store.listFor([bob, cAsk, gAsk]), []);
    assert.deepEqual(await store.summariesFor(testTenant, [bob, cAsk, gAsk]), []);
    assert.deepEqual((await store.sharedGrantees(testTenant)).scopes, [cUse]);
    assert.deepEqual((await store.sharedGrantees(testTenant, p.id)).scopes, [cUse]);
    assert.deepEqual(await store.pinnedIn([cAsk, cUse]), new Map([[cUse, p.id]]));
    assert.equal((await store.roles([ada, cAsk], p.id)).get(p.id), "owner");
    assert.equal((await store.roles([writer, bob])).get(p.id), "write");
    assert.deepEqual(
      (await store.listFor([cUse, cAsk])).map((row) => [row.id, row.role]),
      [[p.id, "read"]],
    );
    assert.deepEqual(
      (await store.summariesFor(testTenant, [cUse, cAsk])).map((row) => row.id),
      [p.id],
    );
    assert.deepEqual(
      (await store.access(p.id)).map((row) => [row.scopeId, row.role]),
      [
        [ada, "owner"],
        [writer, "write"],
        [cUse, "read"],
        [cAsk, "ask"],
        [gAsk, "ask"],
        [bob, "ask"],
      ],
    );
  } finally {
    await owner.close();
  }
});

test("provisionPersonaSlackChannel enforces tenant/managed eligibility, fail-closed identity refresh, and archive error reporting", async () => {
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  const res = await provisionPersonaSlackChannel(
    {
      tenant: testTenant,
      personas: {
        create: async () => ({ status: "invalid", message: "rejected" }),
        pinnedIn: async () => new Map(),
      },
      slackInstallation: { get: async () => null, status: async () => ({ configured: false, managed: false }) },
      slackEnvBotToken: "synthetic-slack-bot-token",
      slackEnvTenant: TEST_TENANT,
      slackWebClient: () => ({
        apiCall: async (method: string, payload?: Record<string, unknown>) => {
          calls.push({ method, payload: payload ?? {} });
          if (method === "conversations.create") return { ok: true, channel: { id: "C_ORPHAN", name: "temp" } };
          if (method === "conversations.archive") return { ok: false, error: "missing_scope" };
          return { ok: true };
        },
      }),
      isActive: () => true,
      directoryMembersFor: async () => new Map(),
      upsertChannels: async () => true,
    },
    ALICE,
    { name: "Temp" },
    [{ scopeId: scopeId("personal", ALICE), role: "owner" }],
    { name: "temp" },
  );
  assert.equal(res.ok, false);
  assert.ok("personaResult" in res && res.personaResult.status === "invalid");
  assert.match(res.personaResult.message, /C_ORPHAN.*missing_scope/);
  assert.ok(calls.some((c) => c.method === "conversations.archive" && c.payload.channel === "C_ORPHAN"));

  const disabledCalls: string[] = [];
  const expectBlocked = async (
    tenant: typeof testTenant,
    managed: boolean,
    name: string,
    channel: string,
    slackEnvTenant?: string,
  ) => {
    const blocked = await provisionPersonaSlackChannel(
      {
        tenant,
        personas: {
          create: async () => {
            throw new Error("should not create");
          },
          pinnedIn: async () => new Map(),
        },
        slackInstallation: { get: async () => null, status: async () => ({ configured: false, managed }) },
        slackEnvBotToken: "synthetic-slack-bot-token",
        ...(slackEnvTenant ? { slackEnvTenant } : {}),
        slackWebClient: () => ({
          apiCall: async (method: string) => {
            disabledCalls.push(method);
            return { ok: true };
          },
        }),
        isActive: () => true,
        directoryMembersFor: async () => new Map(),
        upsertChannels: async () => true,
      },
      ALICE,
      { name },
      [{ scopeId: scopeId("personal", ALICE), role: "owner" }],
      { name: channel },
    );
    assert.equal(blocked.ok, false);
    assert.ok("error" in blocked && blocked.error === "slack_not_configured");
    assert.equal(disabledCalls.length, 0);
  };
  await expectBlocked(testTenant, true, "Blocked", "blocked", TEST_TENANT);
  await withTenant("00000000-0000-4000-8000-0000000000bb", (other) =>
    expectBlocked(other, false, "CrossTenant", "cross-tenant", TEST_TENANT),
  );
  await expectBlocked(testTenant, false, "MultiTenant", "multi-tenant");

  const refreshCalls: string[] = [];
  const refreshFailed = await provisionPersonaSlackChannel(
    {
      tenant: testTenant,
      personas: {
        create: async () => ({
          status: "ok",
          value: {
            id: "p1",
            name: "SkipInvite",
            description: "",
            instructions: "",
            role: "owner",
            version: 1,
            createdBy: ALICE,
            createdAt: 1,
            updatedAt: 1,
          },
        }),
        pinnedIn: async () => new Map(),
      },
      slackInstallation: { get: async () => null, status: async () => ({ configured: false, managed: false }) },
      slackEnvBotToken: "synthetic-slack-bot-token",
      slackEnvTenant: TEST_TENANT,
      slackWebClient: () => ({
        apiCall: async (method: string) => {
          refreshCalls.push(method);
          if (method === "conversations.create") return { ok: true, channel: { id: "C_SKIP", name: "skip" } };
          return { ok: true };
        },
      }),
      isActive: () => true,
      refreshIdentity: async () => {
        throw new Error("directory unavailable");
      },
      directoryMembersFor: async () =>
        new Map([[ALICE, { principalId: ALICE, slackId: "U_ALICE_01", displayName: "Alice", type: "internal" }]]),
      upsertChannels: async () => true,
    },
    ALICE,
    { name: "SkipInvite" },
    [{ scopeId: scopeId("personal", ALICE), role: "owner" }],
    { name: "skip" },
  );
  assert.equal(refreshFailed.ok, true);
  assert.equal(refreshFailed.slackChannel.invited, 0);
  assert.match(String(refreshFailed.slackWarning), /invitations were skipped/);
  assert.ok(!refreshCalls.includes("conversations.invite"));
});

test("org-only persona grants apply only to active internal people while linked channels keep working for guests and room actors", async () => {
  const { built, personas } = setup();
  const ch = scopeId("channel", "C_LINKED");
  const mk = (name: string, access: Array<{ scopeId: string; role: "read"; pinned?: boolean }>) =>
    personas.create(ALICE, { name, access }).then(ok);
  const orgBot = await mk("Org Bot", [{ scopeId: scopeId("org", orgId()), role: "read" }]);
  const chanBot = await mk("Channel Bot", [{ scopeId: ch, role: "read", pinned: true }]);
  const ownBot = await mk("Direct Bot", [{ scopeId: scopeId("personal", BOB), role: "read" }]);
  await built.identity.deactivate(BOB);
  const roomActor = scopeActor(ch);
  for (const actor of [BOB, roomActor]) {
    assert.deepEqual([await personas.role(actor, orgBot.id), await personas.role(actor, orgBot.id, ch)], [null, null]);
    assert.deepEqual(
      ok(await personas.list(actor, [ch, scopeId("org", orgId())])).map((p) => p.id),
      [chanBot.id],
    );
    assert.equal(typeof (await personas.forTurn(orgBot.id, actor, ch)), "string");
    assert.equal(
      (await unsharedAppRefusal(personas, { surface: "slack", personaId: orgBot.id }, actor, ch))?.status,
      "refused",
    );
    assert.equal(await personas.role(actor, chanBot.id, ch), "read");
    assert.equal(typeof (await personas.forTurn(chanBot.id, actor, ch)), "object");
    assert.equal(typeof (await personas.forTurn(undefined, actor, ch)), "object");
    assert.equal(await unsharedAppRefusal(personas, { surface: "slack", personaId: chanBot.id }, actor, ch), undefined);
    assert.deepEqual(
      (await personas.summaries(testTenant, actor, ch)).map((b) => b.id),
      [chanBot.id],
    );
  }
  assert.deepEqual(ok(await personas.list(BOB)), []);
  assert.equal((await personas.detail(BOB, ownBot.id)).status, "not_found");
  assert.equal((await personas.create(roomActor, { name: "SysBot" })).status, "invalid");
  assert.equal(await personas.role(ALICE, orgBot.id, ch), "owner");
  await built.identity.reactivate(BOB);
  assert.deepEqual([await personas.role(BOB, orgBot.id), await personas.role(BOB, ownBot.id)], ["read", "read"]);
});

test("persona HTTP routes scope room-bound capabilities and keep management in personal DM or web sessions", async () => {
  const { built, personas, sysprompt } = setup();
  const room = scopeId("channel", "C_ROOM");
  const me = scopeId("personal", ALICE);
  await seedMembers(built.app, [
    testMember(ALICE, "Alice"),
    testMember(BOB, "Bob"),
    { principalId: "G_ROOM", displayName: "Guest", type: "guest" },
  ]);
  const sync = (ids: string[]) =>
    storeChannels(
      built.directory,
      [privateRoom("C_ROOM", "room")],
      ids.map((principalId) => channelPair("C_ROOM", principalId)),
      Date.now(),
      ["C_ROOM"],
      [],
      true,
    );
  await sync([ALICE, BOB]);
  const priv = ok(await personas.create(ALICE, { name: "Private Bot", instructions: "secret" }));
  const orgB = ok(
    await personas.create(ALICE, { name: "Org Bot", access: [{ scopeId: scopeId("org", orgId()), role: "read" }] }),
  );
  const roomB = ok(
    await personas.create(ALICE, { name: "Room Bot", access: [{ scopeId: room, role: "read", pinned: true }] }),
  );
  const dm = await sysprompt(ALICE, { kind: "dm", threadRef: "dm:U_ALICE:room-test" });
  ok(await personas.assign(ALICE, (await built.sessions.get(dm.sessionId))!, roomB.id));
  const cronBase = { owner: ALICE, createdBy: ALICE, schedule: { everyMs: 3_600_000 } };
  await built.app.createCron({
    ...cronBase,
    ownerScopeId: me,
    title: "Private Cron",
    action: "x",
    sessionRef: "dm:U_ALICE:room-test",
  });
  await built.app.createCron({
    ...cronBase,
    ownerScopeId: scopeId("persona", roomB.id),
    title: "Room Bot Cron",
    action: "y",
  });
  const rTurn = await sysprompt(ALICE, { kind: "channel", channelRef: "C_ROOM", threadRef: "channel:C_ROOM:t1" });
  const botScope = scopeId("persona", roomB.id);
  const botActorId = scopeActor(botScope);
  const botDmScope = scopeId("personal", botActorId);
  const sysDmSession = await built.sessions.getOrCreateByThread("bot-sys:dm", "dm", botDmScope);
  const sysBotSession = await built.sessions.getOrCreateByThread("bot-sys:scope", "dm", botScope);
  await built.sessions.addParticipants([sysDmSession.id, sysBotSession.id], [botActorId]);

  const srv = createInsecureTestServer(built.app, {
    ...testCore(built),
    capabilitySecret: TEST_CAPABILITY_SECRET,
    runs: liveRunStore(),
  });
  srv.listen(0);
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, token?: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(token ? { "x-agent-capability": token } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const exp = Date.now() + CAPABILITY_TTL_MS;
  const members = [
    { id: ALICE, type: "internal" as const },
    { id: BOB, type: "internal" as const },
  ];
  const mint = (x: Record<string, unknown>) =>
    mintCapabilityToken({ ...liveRunClaims(ALICE), actorId: ALICE, exp, ...x } as never, TEST_CAPABILITY_SECRET);
  const [roomCap, dmCap, botCap, noAudDm, noAudRoom, sysDmCap, sysBotCap, sysOtherCap] = await Promise.all([
    mint({ scopeId: room, audienceScopeId: room, sessionId: rTurn.sessionId, members }),
    mint({ scopeId: me, audienceScopeId: me, sessionId: dm.sessionId }),
    mint({ scopeId: me, audienceScopeId: me, botActor: true }),
    mint({ scopeId: me, sessionId: dm.sessionId }),
    mint({ scopeId: room, sessionId: rTurn.sessionId, members }),
    mint({ actorId: botActorId, scopeId: botDmScope, audienceScopeId: botDmScope, sessionId: sysDmSession.id }),
    mint({ actorId: botActorId, scopeId: botScope, audienceScopeId: botScope, sessionId: sysBotSession.id }),
    mint({
      actorId: botActorId,
      scopeId: scopeId("persona", priv.id),
      audienceScopeId: scopeId("persona", priv.id),
    }),
  ]);
  const check = async (tok: string | undefined, rows: ReadonlyArray<readonly [string, string, unknown, number]>) => {
    for (const [m, p, b, st] of rows) assert.equal((await call(m, p, tok, b)).status, st, `${m} ${p}`);
  };
  try {
    const items = (await call("GET", "/v1/personas", roomCap)).json.personas as Array<{
      id: string;
      crons: Array<{ title: string }>;
    }>;
    assert.deepEqual(items.map((p) => p.id).sort(), [orgB.id, roomB.id].sort());
    assert.deepEqual(
      items.find((p) => p.id === roomB.id)?.crons.map((c) => c.title),
      ["Room Bot Cron"],
    );
    const sPath = `/v1/sessions/${rTurn.sessionId}/persona`;
    const rPath = `/v1/personas/${roomB.id}`;
    await check(roomCap, [
      ["GET", rPath, undefined, 200],
      ["GET", `/v1/personas/${priv.id}`, undefined, 404],
      ["GET", `/v1/personas/${priv.id}/versions`, undefined, 404],
      ["PUT", sPath, { personaId: roomB.id }, 200],
      ["PUT", sPath, { personaId: orgB.id }, 200],
      ["PUT", sPath, { personaId: priv.id }, 404],
      ["POST", "/v1/personas", { name: "Blocked" }, 403],
      ["PATCH", rPath, { description: "nope" }, 403],
      ["POST", `${rPath}/versions/1/restore`, {}, 403],
      ["PUT", `${rPath}/access`, { access: [{ scopeId: me, role: "owner" }] }, 403],
      ["DELETE", rPath, {}, 403],
      ["GET", `${rPath}/slack`, undefined, 403],
      ["POST", `${rPath}/slack/create`, {}, 403],
      ["PUT", `${rPath}/slack`, { botToken: "t", signingSecret: "s" }, 403],
      ["DELETE", `${rPath}/slack`, {}, 403],
    ]);
    await sync([ALICE, BOB, "G_ROOM"]);
    const guestItems = (await call("GET", "/v1/personas", roomCap)).json.personas as Array<{
      id: string;
      crons: unknown[];
    }>;
    assert.deepEqual(
      guestItems.map((p) => [p.id, p.crons.length]),
      [[roomB.id, 0]],
    );
    const guestDetail = (await call("GET", rPath, roomCap)).json.persona as {
      access: Array<{ scopeId: string; label?: string }>;
    };
    assert.equal(guestDetail.access.find((g) => g.scopeId === me)?.label, "Alice");
    await check(roomCap, [
      ["GET", `/v1/personas/${orgB.id}`, undefined, 404],
      ["PUT", sPath, { personaId: roomB.id }, 200],
      ["PUT", sPath, { personaId: orgB.id }, 404],
    ]);
    for (const [tok, sid] of [
      [noAudDm, dm.sessionId],
      [noAudRoom, rTurn.sessionId],
    ] as const) {
      assert.deepEqual((await call("GET", "/v1/personas", tok)).json.personas, []);
      await check(tok, [
        ["GET", rPath, undefined, 404],
        ["GET", `/v1/personas/${priv.id}`, undefined, 404],
        ["GET", `/v1/personas/${priv.id}/versions`, undefined, 404],
        ["PUT", `/v1/sessions/${sid}/persona`, { personaId: roomB.id }, 404],
        ["PATCH", `/v1/personas/${priv.id}`, { description: "no-aud" }, 403],
      ]);
    }
    for (const [tok, sid] of [
      [sysDmCap, sysDmSession.id],
      [sysBotCap, sysBotSession.id],
    ] as const) {
      const ownItems = (await call("GET", "/v1/personas", tok)).json.personas as Array<{ id: string }>;
      assert.deepEqual(
        ownItems.map((p) => p.id),
        [roomB.id],
      );
      await check(tok, [
        ["GET", rPath, undefined, 200],
        ["GET", `${rPath}/versions`, undefined, 200],
        ["PUT", `/v1/sessions/${sid}/persona`, { personaId: roomB.id }, 200],
        ["GET", `/v1/personas/${priv.id}`, undefined, 404],
        ["GET", `/v1/personas/${orgB.id}`, undefined, 404],
        ["GET", `/v1/personas/${priv.id}/versions`, undefined, 404],
        ["PUT", `/v1/sessions/${sid}/persona`, { personaId: priv.id }, 404],
        ["PUT", `/v1/sessions/${sid}/persona`, { personaId: orgB.id }, 404],
        ["PATCH", rPath, { description: "sys" }, 403],
      ]);
    }
    assert.deepEqual((await call("GET", "/v1/personas", sysOtherCap)).json.personas, []);
    await check(sysOtherCap, [
      ["GET", `/v1/personas/${priv.id}`, undefined, 404],
      ["GET", rPath, undefined, 404],
    ]);
    await built.identity.deactivate(botActorId);
    await check(sysDmCap, [
      ["GET", "/v1/personas", undefined, 401],
      ["GET", rPath, undefined, 401],
    ]);
    await built.identity.reactivate(botActorId);
    assert.deepEqual((await call("GET", "/v1/personas", botCap)).json.personas, []);
    await check(botCap, [
      ["PATCH", `/v1/personas/${priv.id}`, { description: "bot" }, 403],
      ["GET", `/v1/personas/${priv.id}/slack`, undefined, 403],
    ]);
    assert.ok(
      ((await call("GET", "/v1/personas", dmCap)).json.personas as Array<{ id: string }>).some((p) => p.id === priv.id),
    );
    await check(dmCap, [
      ["PATCH", `/v1/personas/${priv.id}`, { description: "dm-ok" }, 200],
      ["POST", `/v1/personas/${priv.id}/versions/1/restore`, {}, 200],
      ["GET", `/v1/personas/${priv.id}/slack`, undefined, 200],
    ]);
    await check(undefined, [["PATCH", `/v1/personas/${priv.id}`, { principalId: ALICE, description: "api-ok" }, 200]]);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test("revoking a person's persona role stops human-owned triggers while keeping system work and preserving jobs on store error", async () => {
  const ran: string[] = [];
  const runTurn = async (t: { input: string }) => (ran.push(t.input), { reply: "ok", modelCalls: 1 });
  const { built, personas } = setup({ agent: { ...createMockAgent(), runTurn } });
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  const [home, schedule] = [scopeId("persona", ada.id), { everyMs: 3_600_000 }];
  const owner = { scopeId: scopeId("personal", ALICE), role: "owner" as const };
  ok(await personas.setAccess(ALICE, ada.id, [owner, { scopeId: scopeId("personal", BOB), role: "write" }]));
  const dst: Destination = { type: "slack", target: "D_BOB", audienceScopeId: scopeId("personal", BOB) };
  const mk = (w: string, x: Record<string, unknown>) =>
    built.app.createCron({ ownerScopeId: home, owner: w, createdBy: w, schedule, ...x });
  const msg = await mk(BOB, { message: "hello", destination: dst });
  const act = await mk(BOB, { action: "check", destination: dst });
  const sys = await mk(scopeActor(home), { action: "upkeep" });
  const keep = await mk(ALICE, { action: "keep" });
  const wh = { ownerScopeId: home, owner: BOB, createdBy: BOB, action: "triage" };
  const hook = await built.app.createWebhook({ ...wh, verification: { scheme: "token", secret: "s3cret" } });
  ok(await personas.setAccess(ALICE, ada.id, [owner]));
  await Promise.all([runNowSettled(built.scheduler, msg.id), runNowSettled(built.scheduler, act.id)]);
  assert.deepEqual([await built.crons.get(msg.id), await built.crons.get(act.id)], [null, null]);
  const req = { headers: {}, presentedToken: "s3cret", rawBody: "{}" };
  assert.equal((await built.webhookReceiver.deliver(hook.id, req)).status, 202);
  await settle(async () => (await built.webhooks.get(hook.id))?.enabled === false);
  await runNowSettled(built.scheduler, sys.id);
  personas.role = async () => Promise.reject(new Error("store unavailable"));
  await runNowSettled(built.scheduler, keep.id);
  const res = [(await built.crons.get(keep.id))?.enabled, ran.length, (await built.deliveries.pending("slack")).length];
  assert.deepEqual([...res, /upkeep/.test(ran[0] ?? "")], [true, 1, 0, true]);
});

test("persona triggers allow visible delivery and refuse hidden destinations without dropping the job or posting error notices", async () => {
  const runTurn = async () => ({ reply: "ok", modelCalls: 1 });
  const { built, personas } = setup({ agent: { ...createMockAgent(), runTurn } });
  built.directory.channelMember = async (c, who) => c === "C_VIS" && who === BOB;
  built.directory.listChannelsFor = async (who) => (who === BOB ? [{ channelId: "C_VIS", name: "vis" }] : []);
  const ada = ok(await personas.create(ALICE, { name: "Ada" }));
  const [home, schedule] = [scopeId("persona", ada.id), { everyMs: 3_600_000 }];
  ok(
    await personas.setAccess(ALICE, ada.id, [
      { scopeId: scopeId("personal", ALICE), role: "owner" },
      { scopeId: scopeId("personal", BOB), role: "write" },
    ]),
  );
  const sOk = await built.sessions.getOrCreateByThread("web:bob:shared", "group", scopeId("group", "web:bob:shared"));
  await built.sessions.addParticipant(sOk.id, BOB);
  const sPriv = await built.sessions.getOrCreateByThread("web:alice:priv", "group", scopeId("group", "web:alice:priv"));
  await built.sessions.addParticipant(sPriv.id, ALICE);
  const dst = (type: "slack" | "web", target: string): Destination => ({ type, target, audienceScopeId: home });
  const mkCron = (owner: string, destination: Destination) =>
    built.app.createCron({ ownerScopeId: home, owner, createdBy: owner, schedule, action: "check", destination });
  const [cVis, cHid, cWebOk, cWebHid, cSys] = await Promise.all([
    mkCron(BOB, dst("slack", "C_VIS")),
    mkCron(BOB, dst("slack", "C_PRIV")),
    mkCron(BOB, dst("web", "web:bob:shared")),
    mkCron(BOB, dst("web", "web:alice:priv")),
    mkCron(scopeActor(home), dst("slack", "C_VIS")),
  ]);
  const hook = await built.app.createWebhook({
    ownerScopeId: home,
    owner: BOB,
    createdBy: BOB,
    action: "triage",
    destination: dst("slack", "C_PRIV"),
    verification: { scheme: "token", secret: "s3cret" },
  });
  await Promise.all([cVis, cHid, cWebOk, cWebHid, cSys].map((c) => runNowSettled(built.scheduler, c.id)));
  assert.equal(
    (await built.webhookReceiver.deliver(hook.id, { headers: {}, presentedToken: "s3cret", rawBody: "{}" })).status,
    202,
  );
  await settle(async () => (await built.webhooks.get(hook.id))?.lastFiredAt !== undefined);
  assert.deepEqual(
    (await built.deliveries.pending("slack")).map((d) => d.destination.target),
    ["C_VIS"],
  );
  assert.deepEqual(
    (await built.deliveries.pending("web")).map((d) => d.destination.target),
    ["web:bob:shared"],
  );
  for (const c of [cVis, cHid, cWebOk, cWebHid, cSys]) assert.equal((await built.crons.get(c.id))?.enabled, true, c.id);
  assert.equal((await built.webhooks.get(hook.id))?.enabled, true);
  built.app.turn = async () => ({ status: "failed", reply: "", reason: "boom" });
  await Promise.all([runNowSettled(built.scheduler, cHid.id), runNowSettled(built.scheduler, cVis.id)]);
  assert.deepEqual(
    (await built.deliveries.pending("slack")).map((d) => d.destination.target),
    ["C_VIS", "C_VIS"],
  );
});
