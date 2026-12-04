import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { scopeId, type ScopeId } from "../src/types.ts";
import type { DriveCommit } from "../src/drive/drive-store.ts";
import { ambientTenant } from "../src/tenants/context.ts";

const ALICE = "U_ALICE";
const BOB = "U_BOB";
const CAROL = "U_CAROL";

async function room() {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "bot-rooms-")) }));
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
  const { built, team, botId, standing } = await room();
  const opened = await Promise.all([standing(ALICE), standing(BOB), standing(ALICE), standing(BOB)]);
  const root = opened[0]!;
  assert.deepEqual([...new Set(opened.map((session) => session?.id))], [root.id]);
  assert.deepEqual([root.scopeId, root.personaId, root.botRootId, root.title], [team, botId, root.id, "Release Bot"]);
  assert.equal(await standing(CAROL), null, "someone outside the Team gets no chat");
  const personal = (await standing(ALICE, scopeId("personal", ALICE)))!;
  assert.notEqual(personal.id, root.id, "a personal chat with the same Bot is a separate room");
  assert.equal((await built.app.personas!.assign(ALICE, root, null)).status, "invalid");

  const worker = await built.sessions.getOrCreateByThread("subagent:w1", "group", team);
  await built.sessions.setParentSession(worker.id, root.id);
  assert.equal((await built.sessions.get(worker.id))!.botRootId, root.id, "a Worker joins its Bot's room");
  await built.sessions.setParentSession(worker.id, null);
  assert.equal((await built.sessions.get(worker.id))!.botRootId, undefined);
});

test("losing access to a Bot or leaving its Team closes every way to read its chats", async () => {
  const { built, app, project, team, share, standing } = await room();
  const root = (await standing(BOB))!;
  await standing(ALICE);
  await app.turn({
    surface: "web",
    actor: { externalId: BOB },
    conversation: { kind: "group", channelRef: team.slice("group:".length), threadRef: root.threadRef },
    text: "zanzibar launch checklist",
  });
  const worker = await built.sessions.getOrCreateByThread("subagent:w2", "group", team);
  await built.sessions.addParticipant(worker.id, BOB);
  await built.sessions.setParentSession(worker.id, root.id);
  const side = await built.sessions.getOrCreateByThread("web:side", "group", team);
  await built.sessions.addParticipant(side.id, BOB);
  const channelRef = team.slice("group:".length);
  const agent = (who: string) =>
    built.sessionSyscalls.forTurn({
      session: side,
      scopeId: team,
      request: {
        surface: "web",
        conversation: { kind: "group", channelRef, threadRef: side.threadRef, audience: [] },
        actor: { id: who, type: "internal" },
      },
    });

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
    listed: (await app.listSessions({ actorId: who })).some((session) => session.id === root.id),
    paged: (await app.listSessionPage(who, { limit: 50, status: "active" })).sessions.some((s) => s.id === root.id),
    searched: (await app.searchSessions({ actorId: who }, "zanzibar")).some((hit) => hit.sessionId === root.id),
    titled: (await app.searchSessions({ actorId: who }, "Release", { titlesOnly: true })).length > 0,
    children: !!(await app.sessionChildren(who, root.id)),
    forked: !!(await app.forkSession(root.id, who, {})),
    drive: !!(await app.botDrive(ambientTenant(), who, worker.id)),
  });
  const all = (value: boolean) => Object.fromEntries(Object.keys(open).map((key) => [key, value]));
  const open = await reads(BOB);
  assert.deepEqual(open, all(true));
  assert.deepEqual(await agentReads(BOB), [true, true]);

  await share([]);
  assert.deepEqual(await reads(BOB), all(false), "revoked Bot access");
  assert.deepEqual(await agentReads(BOB), [false, false], "an agent working for them is refused too");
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
    return (commit as Extract<DriveCommit, { ok: true }>).revisions[0]!;
  };
  const refusal = (commit: DriveCommit) => (commit.ok ? "ok" : commit.reason);
  const write = (opId: string, path: string, body: string, baseEtag?: string | null) =>
    workerDrive.commit([{ opId, path, content: Buffer.from(body), ...(baseEtag !== undefined ? { baseEtag } : {}) }]);

  const first = revision(await write("op-1", "reports/brief.md", "draft one", null));
  assert.equal(await text("reports/brief.md"), "draft one", "the Bot reads what its Worker saved");
  assert.deepEqual([first.seq, first.actor, first.size], [1, BOB, 9]);

  assert.deepEqual(revision(await write("op-1", "reports/brief.md", "draft one", null)), first, "a retry is a no-op");
  assert.equal(refusal(await write("op-1", "reports/brief.md", "something else", null)), "op_reused");
  assert.equal(refusal(await write("op-2", "reports/brief.md", "stale", "not-the-etag")), "conflict");
  assert.equal(refusal(await write("op-3", "reports/brief.md", "clobber", null)), "conflict");
  assert.equal(refusal(await write("op-4", "../escape", "x")), "invalid_path");
  const second = revision(await write("op-5", "reports/brief.md", "draft two", first.etag));
  assert.equal(second.seq, 2);

  const gone = revision(await botDrive.commit([{ opId: "op-6", path: "reports/brief.md", delete: true }]));
  assert.deepEqual([gone.deleted, gone.size, gone.sha256], [true, 0, undefined]);
  assert.equal(await text("reports/brief.md"), null);
  assert.deepEqual(await botDrive.list({ limit: 10 }), []);
  assert.equal(
    refusal(await botDrive.commit([{ opId: "op-7", path: "reports/brief.md", restoreSeq: 3 }])),
    "not_found",
  );

  const restored = revision(await botDrive.commit([{ opId: "op-8", path: "reports/brief.md", restoreSeq: 1 }]));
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

  revision(await write("op-9", "notes.md", "keep"));
  const sweep = await botDrive.commit([
    { opId: "op-10", path: "notes.md", delete: true },
    { opId: "op-11", path: "extra.md", content: Buffer.from("new") },
  ]);
  assert.equal(refusal(sweep), "mass_delete", "a sync that would delete half the Drive is refused");
  assert.deepEqual(
    (await botDrive.list({ limit: 10 })).map((file) => file.path),
    ["notes.md", "reports/brief.md"],
    "and it changes nothing",
  );
  assert.equal(await app.botDrive(ambientTenant(), CAROL, root.id), null);
});
