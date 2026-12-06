import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { createInsecureTestServer, createServer } from "../src/api/server.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { CAPABILITY_TTL_MS, CONTROL_PLANE_AUD, mintCapabilityToken } from "../src/auth/capability-token.ts";
import { scopeId, type ScopeId, type Session } from "../src/types.ts";
import { testCapability } from "./support/session-syscalls.ts";
import { ambientTenant } from "../src/tenants/context.ts";
import { cardsShownInSession } from "../src/api/session-approval-cards.ts";
import type { ApiCtx } from "../src/api/routes/route.ts";
import type { PendingApprovalRecord } from "../src/types.ts";
import { routedPersonaTurn } from "../src/personas/persona-service.ts";

const ALICE = "U_ALICE";
const BOB = "U_BOB";
const CAROL = "U_CAROL";

async function room(config: Parameters<typeof testConfig>[0] = {}) {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "bot-rooms-")), ...config }));
  const { app } = built;
  const personas = app.personas!;
  const people = [ALICE, BOB, CAROL];
  for (const who of people) await built.featureFlags.setEnabled("personas", scopeId("personal", who), true, "admin");
  await app.upsertDirectory(people.map((who) => ({ principalId: who, displayName: who.slice(2), type: "internal" })));
  const project = (await app.createProject(ALICE, "Launch"))!;
  await app.addProjectMember(project.id, ALICE, BOB);
  const team = project.scopeId as ScopeId;
  const created = await personas.create(ALICE, { name: "Release Bot" });
  assert.equal(created.status, "ok");
  const botId = (created as { value: { id: string } }).value.id;
  const share = (grantees: ScopeId[]) =>
    personas.setAccess(ALICE, botId, [
      { scopeId: scopeId("personal", ALICE), role: "owner" },
      ...grantees.map((grantee) => ({ scopeId: grantee, role: "read" as const })),
    ]);
  await share([team]);
  const standing = (who: string, scope: ScopeId = team) =>
    app.standingBotSession(ambientTenant(), who, { scopeId: scope, personaId: botId });
  return { built, app, project, team, botId, share, standing };
}

test("a Bot has one standing chat per Team, however many people open it at once", async () => {
  const { built, app, team, botId, standing } = await room();
  const existing = () =>
    app.standingBotSession(ambientTenant(), ALICE, { scopeId: team, personaId: botId, existing: true });
  assert.equal(await existing(), null, "looking for a chat does not open one");
  const opened = await Promise.all([standing(ALICE), standing(BOB), standing(ALICE), standing(BOB)]);
  const root = opened[0]!;
  assert.equal((await existing())?.id, root.id);
  const elsewhere = (await app.createProject(ALICE, "Elsewhere"))!.scopeId as ScopeId;
  assert.equal(await standing(ALICE, elsewhere), null, "a Bot opens only in a Team it is shared with");
  assert.deepEqual([...new Set(opened.map((session) => session?.id))], [root.id]);
  assert.deepEqual([root.scopeId, root.personaId, root.botRootId, root.title], [team, botId, root.id, "Release Bot"]);
  assert.equal(await standing(CAROL), null, "someone outside the Team gets no chat");
  const personal = (await app.standingBotSession(ambientTenant(), ALICE, { personaId: botId }))!;
  assert.equal(personal.scopeId, scopeId("personal", ALICE), "with no Team named, the chat is the personal one");
  assert.equal(
    (await app.addSessionParticipants(ambientTenant(), personal.id, ALICE, [BOB], [BOB])).status,
    "forbidden",
    "a Bot's own chat is not turned into a shared chat",
  );
  assert.equal((await built.app.personas!.assign(ALICE, root, null)).status, "invalid");
  assert.equal(await built.sessions.setPersona(root.id, null), false, "the store refuses to re-point a Bot's own chat");
  assert.equal((await built.sessions.get(root.id))!.personaId, botId);
  const other = (await app.personas!.create(ALICE, { name: "Other Bot" })) as { value: { id: string } };
  const wears = await app.personas!.forTurn(botId, ALICE, team);
  const ruled = { persona: other.value.id, ruleId: "rule" };
  const answering = await routedPersonaTurn(app.personas!, ruled, botId, wears, ALICE, team, true);
  assert.equal(answering.turn, wears, "a decision rule cannot make another Bot answer in a Bot's own chat");
  const blank = (await app.forkSession(personal.id, ALICE, {}))!.session;
  assert.equal((await built.sessions.get(blank.id))!.botRootId, personal.id, "a fork of an empty chat joins the room");
  await app.turn({
    surface: "web",
    actor: { externalId: ALICE },
    conversation: { kind: "dm", threadRef: personal.threadRef },
    text: "hello",
  });
  const copy = (await app.forkSession(personal.id, ALICE, {}))!.session;
  const copied = (await built.sessions.get(copy.id))!;
  assert.deepEqual([copied.botRootId, copied.personaId], [personal.id, botId], "a copy stays with its Bot");
  assert.equal((await built.app.personas!.assign(ALICE, copied, null)).status, "invalid", "a copy keeps its Bot");
  assert.equal(
    (await app.addSessionParticipants(ambientTenant(), copy.id, ALICE, [BOB], [BOB])).status,
    "forbidden",
    "nor is a copy of it, so deleting the chat never takes a chat other people are in",
  );
  assert.equal(await app.deleteSession(ambientTenant(), personal.id, ALICE, async () => true), "deleted");
  assert.equal(await built.sessions.get(copy.id), null, "deleting a Bot's chat deletes the copies made from it");

  const worker = await built.sessions.getOrCreateByThread("subagent:w1", "group", team);
  await built.sessions.setParentSession(worker.id, root.id);
  assert.equal((await built.sessions.get(worker.id))!.botRootId, root.id, "a Worker joins its Bot's room");
  await built.sessions.setParentSession(worker.id, null);
  assert.equal((await built.sessions.get(worker.id))!.botRootId, root.id, "and stays in it when detached");
  assert.equal(await built.sessions.setPersona(worker.id, other.value.id), false, "a Worker keeps its Bot");
  await built.sessions.deleteSession(root.id);
  assert.equal(await built.sessions.get(worker.id), null, "the database removes a room's sessions with its chat");
});

test("losing access to a Bot or leaving its Team closes every way to read its chats", async () => {
  const { built, app, project, team, share, standing } = await room();
  const root = (await standing(BOB))!;
  await standing(ALICE);
  const say = (who: string) =>
    app.turn({
      surface: "web",
      actor: { externalId: who },
      conversation: { kind: "group", channelRef: team.slice("group:".length), threadRef: root.threadRef },
      text: "zanzibar launch checklist",
    });
  assert.notEqual((await say(BOB)).status, "refused");
  const run = (await built.runs.lastFinishedForThreads([root.threadRef])).get(root.threadRef)!;
  const copy = (await app.forkSession(root.id, BOB, {}))!.session;
  const [quoted] = await built.sessions.visibleItems(root.id, BOB);
  const aside = (await app.forkSession(root.id, BOB, {
    sideChat: { entrySeq: quoted!.seq, quote: "zanzibar", occurrence: 0 },
  }))!.session;
  const loose = await built.sessions.getOrCreateByThread("subagent:w-loose", "group", team);
  await built.sessions.addParticipant(loose.id, BOB);
  await built.sessions.setParentSession(loose.id, root.id);
  assert.ok(await app.detachSession(loose.id, BOB));
  const worker = await built.sessions.getOrCreateByThread("subagent:w2", "group", team);
  await built.sessions.addParticipant(worker.id, BOB);
  await built.sessions.setParentSession(worker.id, root.id);
  const side = await built.sessions.getOrCreateByThread("web:side", "group", team);
  await built.sessions.addParticipant(side.id, BOB);
  const channelRef = team.slice("group:".length);
  const scopeVersion = await built.projects.version(channelRef);
  const turnIn = (session: Session, who: string, joined: string[] = []) => {
    const actor = { id: who, type: "internal" as const };
    const audience: Array<typeof actor> = [];
    const binding = {
      session,
      scopeId: team,
      request: {
        surface: "web",
        conversation: { kind: "group" as const, channelRef, threadRef: session.threadRef, audience },
        actor,
      },
    };
    const capability = { ...testCapability(binding), scopeVersion };
    audience.push(...joined.map((id) => ({ id, type: "internal" as const })));
    return built.sessionSyscalls.forTurn({ ...binding, capability });
  };
  const agent = (who: string) => turnIn(side, who);

  const agentReads = async (who: string) => {
    const listed = await agent(who).list!();
    return [
      (await agent(who).read({ target: root.id })).ok,
      listed.ok && listed.sessions.some((session) => session.sessionId === root.id),
    ];
  };
  const reads = async (who: string) => ({
    transcript: !!(await app.getSessionForViewer(root.id, { actorId: who })),
    worker: !!(await app.getSessionForViewer(worker.id, { actorId: who })),
    copy: !!(await app.getSessionForViewer(copy.id, { actorId: who })),
    aside: !!(await app.getSessionForViewer(aside.id, { actorId: who })),
    detached: !!(await app.getSessionForViewer(loose.id, { actorId: who })),
    run: !!(await app.getRun(run.id, who)),
    notified: (await app.botReaders(root.id, [who])).length === 1,
    listed: (await app.listSessions(ambientTenant(), { actorId: who })).some((session) => session.id === root.id),
    paged: (await app.listSessionPage(ambientTenant(), who, { limit: 50, status: "active" })).sessions.some(
      (s) => s.id === root.id,
    ),
    searched: (await app.searchSessions({ actorId: who }, "zanzibar")).some((hit) => hit.sessionId === root.id),
    titled: (await app.searchSessions({ actorId: who }, "Release", { titlesOnly: true })).length > 0,
    children: !!(await app.sessionChildren(ambientTenant(), who, root.id)),
    forked: !!(await app.forkSession(root.id, who, {})),
  });
  const roomAgent = {
    actorId: ALICE,
    scopeId: team,
    scopeVersion,
    audienceScopeId: team,
    internalAudience: true,
    personAuthority: true,
    aud: CONTROL_PLANE_AUD,
    exp: Date.now() + CAPABILITY_TTL_MS,
  };
  const home = await built.sessions.getOrCreateByThread(`web:${BOB}:direct`, "dm", scopeId("personal", BOB));
  await built.approvals.put("ask-1", {
    sessionId: root.id,
    command: "deploy",
    cardTo: BOB,
    request: { actor: { externalId: BOB }, scopeVersion },
  } as PendingApprovalRecord);
  const besideBob = async () => [
    !!(await app.getSessionForViewer(root.id, roomAgent)),
    (await cardsShownInSession({ deps: testCore(built), app } as unknown as ApiCtx, home.id, BOB)).length,
    !!(await app.getApproval("ask-1")),
  ];
  assert.deepEqual(await besideBob(), [true, 1, true]);
  const unconfirmed = { ...roomAgent, internalAudience: false, sessionId: root.id };
  assert.equal(
    await app.getSessionForViewer(root.id, unconfirmed),
    null,
    "a room that cannot be confirmed reads nothing",
  );
  const all = (value: boolean) => Object.fromEntries(Object.keys(open).map((key) => [key, value]));
  const open = await reads(BOB);
  assert.deepEqual(open, all(true));
  assert.deepEqual(await agentReads(BOB), [true, true]);
  await built.sessions.addParticipant(root.id, CAROL);
  const withCarol = await turnIn(side, BOB, [CAROL]).list!();
  assert.ok(
    withCarol.ok && !withCarol.sessions.some((s) => s.sessionId === root.id),
    "but not beside someone without the Bot",
  );

  await share([]);
  assert.deepEqual(await reads(BOB), all(false), "revoked Bot access");
  assert.deepEqual(await agentReads(BOB), [false, false], "an agent working for them is refused too");
  assert.deepEqual(
    await besideBob(),
    [false, 0, false],
    "an agent in their Team chat, their Home cards and their pending approval close too",
  );
  assert.equal((await agent(BOB).write({ target: root.id, text: "still there?" })).ok, false);
  const inRoom = turnIn(root, BOB);
  await assert.rejects(() => inRoom.read({}), /no longer has access to this Bot/);
  assert.equal((await say(BOB)).status, "refused", "and they can no longer send to the chat");
  assert.deepEqual(await app.botReadable([ALICE], [{ botRootId: "gone" }]), [], "a room with no chat is closed");
  assert.deepEqual(await app.botReaders("gone", [ALICE]), [], "and nobody is told about a chat that is gone");
  const unavailable = async (id: string, who: string) => (await app.sessionUnavailable(id, who)).message;
  assert.equal(await unavailable(root.id, BOB), "Request access from ALICE");
  assert.equal(await unavailable(root.id, CAROL), "Conversation unavailable");
  assert.equal(await unavailable("missing", BOB), "Conversation unavailable");
  assert.equal((await reads(ALICE)).transcript, true, "the owner keeps access");

  await share([team]);
  assert.equal((await reads(BOB)).transcript, true, "access returns with the grant");
  await app.removeProjectMember(project.id, ALICE, BOB);
  assert.equal((await reads(BOB)).transcript, false, "left the Team");
  assert.equal(await unavailable(root.id, BOB), "Conversation unavailable");

  assert.equal((await app.personas!.remove(ALICE, root.personaId!, () => {})).status, "ok");
  assert.equal((await reads(ALICE)).transcript, false, "a deleted Bot's Team chat closes for everyone");
  assert.equal(await unavailable(root.id, ALICE), "Conversation unavailable");
});

test("an agent's token loses pins when its person loses the Bot", async () => {
  const secret = "bot-rooms-secret-value!".repeat(2);
  const { built, share, standing } = await room({ signingSecret: secret });
  const root = (await standing(BOB))!;
  const server = createServer(built.app, {
    ...testCore(built),
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    signingSecret: secret,
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const token = await mintCapabilityToken(
    {
      actorId: BOB,
      scopeId: scopeId("personal", BOB),
      aud: CONTROL_PLANE_AUD,
      exp: Date.now() + CAPABILITY_TTL_MS,
      internalAudience: true,
      personAuthority: true,
      threadRef: root.threadRef,
    },
    secret,
  );
  const status = async (method: string, path: string, body?: unknown) =>
    (
      await fetch(`http://localhost:${(server.address() as AddressInfo).port}${path}`, {
        method,
        headers: { "content-type": "application/json", "x-agent-capability": token },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
    ).status;
  try {
    assert.equal(await status("POST", "/v1/pins", { text: "note" }), 200);
    await share([]);
    assert.equal(await status("POST", "/v1/pins", { text: "note" }), 403);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a canvas and a queued message close when their person loses the Bot", async () => {
  const { built, share, standing } = await room();
  const own = scopeId("personal", BOB);
  await built.featureFlags.setEnabled("ui_canvas", own, true, "admin");
  const chat = (await standing(BOB, own))!;
  const server = createInsecureTestServer(built.app, { ...testCore(built), uiState: built.uiState });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = () => `http://localhost:${(server.address() as AddressInfo).port}`;
  const dismiss = async () =>
    (
      await fetch(`${base()}/v1/ui/canvases/${chat.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ principalId: BOB, dismiss: true }),
      })
    ).status;
  try {
    const link = await fetch(`${base()}/v1/sessions/${chat.id}/share`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ principalId: BOB, audience: "internal" }),
    });
    assert.equal(link.status, 409, "a Bot's chat cannot be shared by link");
    assert.equal(await dismiss(), 200);
    await share([]);
    assert.equal(await dismiss(), 404);
    const queued = await built.orchestrator.handleTurn({
      surface: "web",
      actor: { id: BOB, type: "internal" },
      conversation: { kind: "dm", threadRef: chat.threadRef, audience: [] },
      text: "sent before the Bot was taken away",
      origin: { kind: "human" },
    });
    assert.equal(queued.status, "refused", "a message still queued when they lost the Bot does not run");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Bot access costs the same queries for one person, approval or queued run as for several", async () => {
  const { built, app, team, standing } = await room();
  const root = (await standing(ALICE))!;
  await standing(BOB);
  const scopeVersion = await built.projects.version(team.slice("group:".length));
  const ask = (id: string, who: string) =>
    built.approvals.put(id, {
      sessionId: root.id,
      command: "deploy",
      request: { actor: { externalId: who }, scopeVersion },
    } as PendingApprovalRecord);
  const queue = (who: string, text: string) =>
    built.runs.enqueue({
      sessionId: root.threadRef,
      request: {
        surface: "web",
        actor: { id: who, type: "internal" },
        conversation: { kind: "group", channelRef: team.slice("group:".length), threadRef: root.threadRef },
        text,
        scopeVersion,
        origin: { kind: "human" },
      } as Parameters<typeof built.runs.enqueue>[0]["request"],
    });
  const pg = (await import("pg")).default;
  const query = pg.Client.prototype.query;
  let queries = 0;
  pg.Client.prototype.query = function counted(this: unknown, ...args: unknown[]) {
    queries++;
    return Reflect.apply(query, this, args);
  } as typeof query;
  const cost = async (work: () => Promise<unknown>) => {
    const runs: number[] = [];
    for (let i = 0; i < 3; i++) {
      queries = 0;
      await work();
      runs.push(queries);
    }
    return Math.min(...runs);
  };
  const own = scopeId("personal", ALICE);
  const inbox = await built.sessions.getOrCreateByThread("web:inbox", "dm", own, undefined, "web");
  await built.sessions.addParticipant(inbox.id, ALICE);
  await app.turn({
    surface: "web",
    actor: { externalId: ALICE },
    conversation: { kind: "dm", threadRef: inbox.threadRef },
    text: "hello",
  });
  const worker = await built.sessions.getOrCreateByThread("subagent:w-cost", "group", team, undefined, "web");
  await built.sessions.setParentSession(worker.id, root.id);
  const slack = await built.sessions.getOrCreateByThread(
    "slack:C1:1",
    "channel",
    scopeId("channel", "C1"),
    undefined,
    "slack",
  );
  const personalTurn = (session: Session) => {
    const actor = { id: ALICE, type: "internal" as const };
    const binding = {
      session,
      scopeId: own,
      request: {
        surface: "web",
        conversation: { kind: "dm" as const, threadRef: session.threadRef, audience: [actor] },
        actor,
      },
    };
    return built.sessionSyscalls.forTurn({
      ...binding,
      capability: { ...testCapability(binding), personAuthority: true },
    });
  };
  const addBotMail = async (name: string) => {
    const created = (await app.personas!.create(ALICE, { name })) as { value: { id: string } };
    const chat = (await app.standingBotSession(ambientTenant(), ALICE, { scopeId: own, personaId: created.value.id }))!;
    await app.turn({
      surface: "web",
      actor: { externalId: ALICE },
      conversation: { kind: "dm", threadRef: chat.threadRef },
      text: "Release zanzibar",
    });
    const sent = await personalTurn(chat).write({
      target: inbox.id,
      peer: true,
      wake: false,
      text: `ping from ${name}`,
    });
    assert.equal(sent.ok, true, sent.ok ? "" : sent.message);
  };
  try {
    const page = () => app.listSessionPage(ambientTenant(), ALICE, { limit: 50, status: "active" });
    const inFlight = () => app.activeRunForThread(root.threadRef, ALICE);
    const search = () => app.searchSessions({ actorId: ALICE }, "Release");
    const recv = () => personalTurn(inbox).receive!(0);
    await ask("ask-a", ALICE);
    await queue(ALICE, "first");
    await addBotMail("Release One");
    const one = [
      await cost(() => app.botReaders(root.id, [ALICE])),
      await cost(page),
      await cost(inFlight),
      await cost(search),
      await cost(recv),
    ];
    await ask("ask-b", BOB);
    await ask("ask-c", BOB);
    await queue(BOB, "second");
    await queue(ALICE, "third");
    await addBotMail("Release Two");
    await addBotMail("Release Three");
    const several = [
      await cost(() => app.botReaders(root.id, [ALICE, BOB, CAROL, BOB])),
      await cost(page),
      await cost(inFlight),
      await cost(search),
      await cost(recv),
    ];
    assert.deepEqual(several, one);
    assert.equal((await recv()).length, 3);
    const getOnly = await cost(() => built.sessions.get(worker.id));
    const getAndParts = getOnly + (await cost(() => built.sessions.participantsOf(root.id)));
    assert.deepEqual(
      [await app.botReaders(worker.id, "everyone"), await cost(() => app.botReaders(worker.id, "everyone"))],
      [[], getOnly],
    );
    assert.deepEqual(
      [await app.botReaders(slack.id, "everyone"), await cost(() => app.botReaders(slack.id, "everyone"))],
      [[], getOnly],
    );
    assert.deepEqual(
      [await app.botReaders(inbox.id, "everyone"), await cost(() => app.botReaders(inbox.id, "everyone"))],
      ["everyone", getOnly],
    );
    assert.deepEqual(
      [await app.botReaders(root.id, [CAROL]), await cost(() => app.botReaders(root.id, [CAROL]))],
      [[], getAndParts],
    );
    assert.deepEqual([...(await app.botReaders(root.id, "everyone"))].sort(), [ALICE, BOB]);
  } finally {
    pg.Client.prototype.query = query;
  }
});
