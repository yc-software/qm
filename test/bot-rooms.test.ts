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
import type { DriveCommit } from "../src/drive/drive-store.ts";
import { ambientTenant } from "../src/tenants/context.ts";
import { createAgentTools } from "../src/agent/agent-tools.ts";
import type { ToolContext } from "../src/tools/primitives.ts";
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
  assert.equal((await built.app.personas!.assign(ALICE, root, null)).status, "invalid");
  assert.equal(await built.sessions.setPersona(root.id, null), false, "the store refuses to re-point a Bot's own chat");
  assert.equal((await built.sessions.get(root.id))!.personaId, botId);
  const other = (await app.personas!.create(ALICE, { name: "Other Bot" })) as { value: { id: string } };
  const wears = await app.personas!.forTurn(botId, ALICE, team);
  const ruled = { persona: other.value.id, ruleId: "rule" };
  const answering = await routedPersonaTurn(app.personas!, ruled, botId, wears, ALICE, team, true);
  assert.equal(answering.turn, wears, "a decision rule cannot make another Bot answer in a Bot's own chat");
  await built.sessions.addParticipant(personal.id, BOB);
  const guest = (await app.botDrive(ambientTenant(), BOB, personal.id))!;
  assert.deepEqual(await guest.commit({ opId: "guest", path: "a.md", content: Buffer.from("x") }), {
    ok: false,
    reason: "read_only",
  });
  const blank = (await app.forkSession(personal.id, ALICE, {}))!.session;
  assert.equal((await built.sessions.get(blank.id))!.botRootId, personal.id, "a fork of an empty chat joins the room");
  await app.turn({
    surface: "web",
    actor: { externalId: ALICE },
    conversation: { kind: "dm", threadRef: personal.threadRef },
    text: "hello",
  });
  const copy = (await app.forkSession(personal.id, ALICE, {}))!.session;
  assert.equal((await built.sessions.get(copy.id))!.botRootId, personal.id);
  assert.equal(await app.deleteSession(ambientTenant(), personal.id, ALICE, async () => true), "deleted");
  assert.equal(await built.sessions.get(copy.id), null, "deleting a Bot's chat deletes the copies made from it");

  const worker = await built.sessions.getOrCreateByThread("subagent:w1", "group", team);
  await built.sessions.setParentSession(worker.id, root.id);
  assert.equal((await built.sessions.get(worker.id))!.botRootId, root.id, "a Worker joins its Bot's room");
  await built.sessions.setParentSession(worker.id, null);
  assert.equal((await built.sessions.get(worker.id))!.botRootId, root.id, "and stays in it when detached");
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
  const turnIn = (session: Session, who: string) => {
    const binding = {
      session,
      scopeId: team,
      request: {
        surface: "web",
        conversation: { kind: "group" as const, channelRef, threadRef: session.threadRef, audience: [] },
        actor: { id: who, type: "internal" as const },
      },
    };
    return built.sessionSyscalls.forTurn({ ...binding, capability: { ...testCapability(binding), scopeVersion } });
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
    listed: (await app.listSessions({ actorId: who })).some((session) => session.id === root.id),
    paged: (await app.listSessionPage(who, { limit: 50, status: "active" })).sessions.some((s) => s.id === root.id),
    searched: (await app.searchSessions({ actorId: who }, "zanzibar")).some((hit) => hit.sessionId === root.id),
    titled: (await app.searchSessions({ actorId: who }, "Release", { titlesOnly: true })).length > 0,
    children: !!(await app.sessionChildren(who, root.id)),
    forked: !!(await app.forkSession(root.id, who, {})),
    drive: !!(await app.botDrive(ambientTenant(), who, worker.id)),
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

test("an agent's token cannot use the Drive routes, and loses pins when its person loses the Bot", async () => {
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
    assert.equal(await status("GET", `/v1/sessions/${root.id}/drive`), 403);
    assert.equal(await status("POST", `/v1/sessions/${root.id}/drive`, { opId: "a", path: "a.md", text: "x" }), 403);
    assert.equal(await status("POST", "/v1/pins", { text: "note" }), 200);
    await share([]);
    assert.equal(await status("POST", "/v1/pins", { text: "note" }), 403);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a canvas closes when its person loses the Bot, and Drive reads refuse an impossible path", async () => {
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
  const driveRead = async (route: string, path: string) =>
    (await fetch(`${base()}/v1/sessions/${chat.id}/drive/${route}?principalId=${BOB}&path=${path}`)).status;
  try {
    assert.deepEqual(
      [await driveRead("history", "a%00b"), await driveRead("content", "a%C2%85b"), await driveRead("history", "a.md")],
      [400, 400, 200],
    );
    assert.equal(await dismiss(), 200);
    await share([]);
    assert.equal(await dismiss(), 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Drive keeps every saved version, and a Worker's brief reaches its Bot", async () => {
  const { built, app, team, standing } = await room();
  const root = (await standing(ALICE))!;
  const worker = await built.sessions.getOrCreateByThread("subagent:w3", "group", team);
  await built.sessions.addParticipant(worker.id, BOB);
  await built.sessions.setParentSession(worker.id, root.id);
  const workerDrive = (await app.botDrive(ambientTenant(), BOB, worker.id))!;
  const botDrive = (await app.botDrive(ambientTenant(), ALICE, root.id))!;
  const text = async (path: string, seq?: number) => {
    const opened = await botDrive.open(path, seq);
    return opened ? Buffer.concat(await opened.stream.toArray()).toString("utf8") : null;
  };
  const revision = (commit: DriveCommit) => {
    assert.equal(commit.ok, true, JSON.stringify(commit));
    return (commit as Extract<DriveCommit, { ok: true }>).revision;
  };
  const refusal = (commit: DriveCommit) => (commit.ok ? "ok" : commit.reason);
  const write = (opId: string, path: string, body: string, baseEtag?: string | null) =>
    workerDrive.commit({ opId, path, content: Buffer.from(body), ...(baseEtag !== undefined ? { baseEtag } : {}) });

  const first = revision(await write("op-1", "reports/brief.md", "draft one", null));
  assert.equal(await text("reports/brief.md"), "draft one", "the Bot reads what its Worker saved");
  assert.deepEqual([first.seq, first.actor, first.size], [1, BOB, 9]);

  assert.deepEqual(revision(await write("op-1", "reports/brief.md", "draft one", null)), first, "a retry is a no-op");
  assert.equal(refusal(await write("op-2", "reports/brief.md", "stale", "not-the-etag")), "conflict");
  assert.equal(refusal(await write("op-3", "reports/brief.md", "clobber", null)), "conflict");
  assert.equal(refusal(await write("op-4", "../escape", "x")), "invalid_path");
  const second = revision(await write("op-5", "reports/brief.md", "draft two", first.etag));
  assert.equal(second.seq, 2);

  const gone = revision(await botDrive.commit({ opId: "op-6", path: "reports/brief.md", delete: true }));
  assert.deepEqual([gone.deleted, gone.size, gone.sha256], [true, 0, undefined]);
  assert.equal(await text("reports/brief.md"), null);
  assert.deepEqual(await botDrive.list({ limit: 10 }), []);
  assert.equal(refusal(await botDrive.commit({ opId: "op-7", path: "reports/brief.md", restoreSeq: 3 })), "not_found");

  const restored = revision(await botDrive.commit({ opId: "op-8", path: "reports/brief.md", restoreSeq: 1 }));
  assert.equal(restored.seq, 4);
  assert.notEqual(restored.etag, first.etag, "a restore is a new version");
  assert.deepEqual([await text("reports/brief.md"), await text("reports/brief.md", 2)], ["draft one", "draft two"]);
  assert.deepEqual(
    (await botDrive.history("reports/brief.md", { limit: 10 })).map((r) => [r.seq, r.deleted]),
    [
      [4, false],
      [3, true],
      [2, false],
      [1, false],
    ],
  );
  assert.deepEqual(
    (await botDrive.history("reports/brief.md", { before: 3, limit: 1 })).map((r) => r.seq),
    [2],
  );

  const approved = { list: true };
  const tool = (drive: typeof botDrive | null) =>
    createAgentTools({
      current: { drive: async () => drive } as unknown as ToolContext,
      pendingApprovals: [],
      toolApprovalGate: (identity) => identity.slice("drive:".length) in approved,
    }).find((t) => t.name === "drive")!;
  const asked = async (drive: typeof botDrive | null, callId: string, params: Record<string, unknown>) =>
    (
      (await tool(drive).execute(callId, params, undefined, undefined, undefined as never)).content[0] as {
        text: string;
      }
    ).text;
  assert.match(
    await asked(botDrive, "t-0", { action: "write", path: "notes.md", content: "unapproved" }),
    /needs human approval/,
    "approving a Drive listing does not approve a save",
  );
  Object.assign(approved, { write: true, read: true });
  assert.match(
    await asked(botDrive, "t-1", { action: "write", path: "notes.md", content: "from the Bot" }),
    /^Saved notes\.md version 5 /,
  );
  assert.match(await asked(botDrive, "t-2", { action: "read", path: "notes.md" }), /from the Bot$/);
  assert.match(await asked(botDrive, "t-3", { action: "list" }), /notes\.md \(12 bytes, version 5\)/);
  assert.match(
    await asked(botDrive, "t-4", { action: "write", path: "notes.md", content: "late", etag: "stale" }),
    /^\[drive failed\] conflict on notes\.md\. Current: notes\.md version 5 /,
  );
  assert.match(await asked(null, "t-5", { action: "list" }), /access to its Bot has ended/);
  assert.match(await asked(workerDrive, "t-6", { action: "write", path: "w.md", content: "worker" }), /^Saved w\.md/);
  assert.match(
    await asked(botDrive, "t-6", { action: "write", path: "b.md", content: "bot" }),
    /^Saved b\.md/,
    "two chats reusing a call id do not swallow each other's saves",
  );
  assert.equal(refusal(await write("op-9", "notes\n.md", "x")), "invalid_path");
  assert.equal(refusal(await write("op-10", "n".repeat(513), "x")), "invalid_path");

  assert.equal(await app.botDrive(ambientTenant(), CAROL, root.id), null);
});
