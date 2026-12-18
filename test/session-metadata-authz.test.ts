import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "./support/build-app.ts";
import { personalScope, type TurnRequest } from "../src/types.ts";
import { testConfig } from "./support/test-config.ts";
import { testTenant } from "./support/test-tenant.ts";
import { configureCommandRules } from "./support/command-rules.ts";

const asMember = { actorId: "member" };

function freshApp() {
  const dataDir = mkdtempSync(join(tmpdir(), "ap-session-authz-"));
  return buildApp(testConfig({ dataDir }));
}

function dm(text: string, thread: string, externalId: string): TurnRequest {
  return { surface: "test", actor: { externalId }, conversation: { kind: "dm", threadRef: thread }, text };
}

test("getSessionForViewer withholds metadata from a non-participant (no session-metadata IDOR)", async () => {
  const { app } = freshApp();

  const outcome = await app.turn(dm("my private question", "web:alice:private", "alice"));
  const sessionId = outcome.sessionId!;
  assert.ok(sessionId);

  const asAlice = await app.getSessionForViewer(sessionId, { actorId: "alice" });
  assert.ok(asAlice, "the owner reads her own session");
  assert.equal(asAlice!.session.id, sessionId);
  assert.equal(asAlice!.session.threadRef, "web:alice:private");

  const asCarol = await app.getSessionForViewer(sessionId, { actorId: "carol" });
  assert.equal(asCarol, null, "a non-participant cannot read the session row");
  assert.deepEqual(await app.sessionTails("carol", [sessionId]), []);
  assert.deepEqual(await app.sessionTails("alice", [sessionId]), [
    { id: sessionId, preview: asAlice.items, hasEarlier: false },
  ]);
});

test("the single-session read applies the shared-chat membership check the session list applies", async () => {
  const built = freshApp();
  await built.app.upsertDirectory([
    { principalId: "owner", displayName: "Owner", type: "internal" },
    { principalId: "member", displayName: "Member", type: "internal" },
  ]);
  await configureCommandRules(built.config);
  const chat = (await built.app.spawnSession("owner", { scopeId: personalScope("owner") }))!.session;
  assert.equal(
    (await built.app.addSessionParticipants(testTenant, chat.id, "owner", ["member"], ["member"])).status,
    "ok",
  );
  const outcome = await built.app.turn({
    surface: "web",
    actor: { externalId: "member" },
    conversation: { kind: "group", channelRef: chat.threadRef, threadRef: chat.threadRef },
    text: "!run git push --force origin main",
  });
  assert.equal(outcome.status, "pending_approval", "the member's own turn parks on an approval only they can read");
  const sessionId = outcome.sessionId!;
  assert.equal(sessionId, chat.id);

  assert.ok(await built.sessions.getForParticipant(sessionId, "member"), "the member is a participant of the row");
  assert.ok(await built.app.getSessionForViewer(sessionId, asMember), "a shared-chat member reads the session");
  assert.ok(
    (await built.app.listSessionApprovals(testTenant, sessionId, "member")).length,
    "and reads the pending approval while membership stands",
  );
  assert.ok(
    (await built.app.listSessions(asMember)).some((session) => session.id === sessionId),
    "the list agrees while membership stands",
  );

  assert.ok((await built.app.searchSessions({ actorId: "member" }, "push")).some((hit) => hit.sessionId === sessionId));
  assert.equal((await built.app.removeSessionParticipant(testTenant, chat.id, "owner", "member")).status, "ok");
  assert.deepEqual(await built.app.searchSessions({ actorId: "member" }, "push"), []);
  assert.equal(
    await built.sessions.getForParticipant(sessionId, "member"),
    null,
    "removing the member removes their participant row",
  );
  assert.equal(
    await built.app.getSessionForViewer(sessionId, asMember),
    null,
    "a dropped shared-chat member cannot read the session one at a time",
  );
  assert.equal(await built.app.getSessionItemForViewer(sessionId, "member", 1), null, "nor a single item");
  assert.equal(await built.app.sessionBackground(sessionId, "member"), null, "nor its background work");
  assert.equal(
    await built.app.updateSession(sessionId, asMember, { title: "stolen" }, testTenant),
    null,
    "nor rename it",
  );
  assert.ok(
    !(await built.app.listSessions(asMember)).some((session) => session.id === sessionId),
    "the list rejects it too, so both paths agree",
  );
});

test("a dropped shared-chat member cannot discard or retitle a session they can no longer read", async () => {
  const built = freshApp();
  await built.app.upsertDirectory([
    { principalId: "owner", displayName: "Owner", type: "internal" },
    { principalId: "member", displayName: "Member", type: "internal" },
  ]);
  const spawned = await built.app.spawnSession("owner", { scopeId: personalScope("owner") });
  const sessionId = spawned!.session.id;
  assert.equal(
    (await built.app.addSessionParticipants(testTenant, sessionId, "owner", ["member"], ["member"])).status,
    "ok",
  );
  assert.ok(await built.app.getSessionForViewer(sessionId, asMember), "a shared-chat member reads the empty shell");

  assert.equal((await built.app.removeSessionParticipant(testTenant, sessionId, "owner", "member")).status, "ok");
  assert.equal(
    await built.sessions.getForParticipant(sessionId, "member"),
    null,
    "removing the member removes their participant row",
  );
  assert.equal(await built.app.regenerateTitle(sessionId, "member"), null, "no retitling a session they cannot read");
  assert.equal(await built.app.discardSession(sessionId, "member"), false, "no discarding it either");
  assert.equal(
    await built.app.discardSession(sessionId, "owner"),
    false,
    "a chat that recorded roster events is nonempty and rejects discard",
  );
  assert.ok(await built.sessions.get(sessionId), "the roster-bearing session survives refused discard");

  const empty = (await built.app.spawnSession("owner", { scopeId: personalScope("owner") }))!.session.id;
  assert.equal(
    await built.app.discardSession(empty, "member"),
    false,
    "a non-participant cannot discard an empty shell",
  );
  assert.equal(await built.app.discardSession(empty, "owner"), true, "the owner can discard a genuinely empty shell");
  assert.equal(await built.sessions.get(empty), null, "the empty shell is deleted");
});
