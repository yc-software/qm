import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { createSessionMailbox, type SessionMessage } from "../src/sessions/session-mailbox.ts";
import { scopeId, type Principal } from "../src/types.ts";
import { testAdvisoryLock, testMap, testDatabaseUrl } from "./support/test-database.ts";
import { testSessionSyscalls } from "./support/session-syscalls.ts";
import { createPostgresRunStore } from "../src/runs/postgres-run-store.ts";
import { createPostgresRunSignalStore } from "../src/runs/postgres-run-signal-store.ts";

const alice: Principal = { id: "alice@example.com", type: "internal" };
const bob: Principal = { id: "bob@example.com", type: "internal" };

test("session search reuses indexed search with live room audience and participant intersection", async () => {
  const { app, sessions, directory } = buildApp(
    testConfig({ dataDir: mkdtempSync(join(tmpdir(), "session-search-tool-")), publicWebUrl: "https://qm.example" }),
  );
  const guest: Principal = { id: "guest@ext.test", type: "guest" };
  await directory.replace([
    { principalId: alice.id, displayName: "Alice", type: "internal" },
    { principalId: bob.id, displayName: "Bob", type: "internal" },
    { principalId: guest.id, displayName: "Guest", type: "guest" },
  ]);
  await directory.replaceGroups([
    { groupId: "room", principalId: alice.id },
    { groupId: "room", principalId: bob.id },
  ]);
  const scope = scopeId("group", "room");
  const current = await sessions.getOrCreateByThread("slack:room:1", "group", scope, undefined, "slack");
  const source = await sessions.getOrCreateByThread("slack:room:2", "group", scope, undefined, "slack");
  const otherRoom = await sessions.getOrCreateByThread(
    "slack:other:1",
    "group",
    scopeId("group", "other"),
    undefined,
    "slack",
  );
  const legacy = await sessions.getOrCreateByThread("slack:room:3", "group", scope);
  const webOnly = await sessions.getOrCreateByThread("web:alice:1", "group", scope);
  for (const s of [current, legacy, webOnly]) {
    await sessions.addParticipant(s.id, alice.id);
    await sessions.addParticipant(s.id, bob.id);
    await sessions.append({ sessionId: s.id }, { kind: "UserMessage", text: "active thread" });
  }
  for (const s of [source, otherRoom]) {
    await sessions.addParticipant(s.id, alice.id);
    await sessions.append({ sessionId: s.id }, { kind: "UserMessage", text: "memo before Bob joined" });
    await sessions.addParticipant(s.id, bob.id);
  }
  const shared = await sessions.append({ sessionId: source.id }, { kind: "UserMessage", text: "memo shared" });
  await sessions.append({ sessionId: otherRoom.id }, { kind: "UserMessage", text: "memo shared" });
  const { runs } = createPostgresRunStore(testDatabaseUrl());
  let members: Principal[] | undefined;
  const signals = createPostgresRunSignalStore(testDatabaseUrl());
  const factory = testSessionSyscalls({
    sessions,
    runs,
    signals,
    steerRun: async (run, signal) => ({ sent: Boolean(await signals.send(run.id, signal)) }),
    mailbox: createSessionMailbox(testMap<SessionMessage>()),
    maxAttempts: 1,
    advisoryLock: testAdvisoryLock(),
    prepareRequest: async (request) => ({
      ...request,
      conversation: { ...request.conversation, publishMembers: members },
    }),
    conversations: {
      list: (viewer) => app.listSessions(viewer),
      start: async () => ({ error: "unused" }),
      search: (input) => app.searchConversations(input),
      roomAudience: (capability) => app.roomAudience(capability),
    },
  });
  const tools = factory.forTurn({
    session: current,
    scopeId: scope,
    request: {
      surface: "slack",
      actor: alice,
      conversation: { kind: "group", threadRef: current.threadRef, audience: [alice], publishMembers: [alice] },
    },
  });
  await assert.rejects(() => tools.search!({ query: "memo" }), /complete principal set/);
  members = [bob];
  const result = await tools.search!({ query: "memo shared" });
  assert.deepEqual(result.failedBackends, []);
  assert.deepEqual(
    result.hits.map((h) => [h.metadata?.sessionId, h.metadata?.seq, h.snippet, h.url]),
    [[source.id, shared.seq, "memo shared", `https://qm.example/s/${source.id}`]],
  );
  assert.equal((await tools.search!({ query: "memo" })).hits.length, 2);
  assert.equal((await tools.search!({ query: "memo shared", limit: 1 })).hits.length, 1);
  const listedOk = await tools.list!();
  assert.ok(listedOk.ok);
  assert.deepEqual(listedOk.sessions.map((s) => s.sessionId).sort(), [current.id, source.id, legacy.id].sort());
  assert.equal((await tools.read({ target: source.id })).ok, true);
  assert.equal((await tools.read({ target: webOnly.id })).ok, false);
  members = [alice];
  assert.equal((await tools.search!({ query: "memo" })).hits.length, 2);
  assert.equal((await tools.search!({ query: "memo", limit: 1 })).hits.length, 1);
  members = [bob, { id: "outsider@example.com", type: "internal" }];
  assert.deepEqual((await tools.search!({ query: "memo" })).hits, []);
  members = [alice, guest];
  await assert.rejects(() => tools.search!({ query: "memo" }), /all-internal/);
  members = [alice, bob];
  await directory.replaceGroups([
    { groupId: "room", principalId: alice.id },
    { groupId: "room", principalId: bob.id },
    { groupId: "room", principalId: guest.id },
  ]);
  await assert.rejects(() => tools.search!({ query: "memo" }), /all-internal/);
  const readAfterGuest = await tools.read({ target: source.id });
  assert.match(readAfterGuest.ok ? "" : readAfterGuest.message, /not shared with everyone/);
  const listedAfterGuest = await tools.list!();
  assert.ok(listedAfterGuest.ok);
  assert.deepEqual(
    listedAfterGuest.sessions.map((s) => s.sessionId),
    [current.id],
  );
  members = undefined;
  const dmScope = scopeId("personal", alice.id);
  const retargeted = factory.forTurn({
    session: await sessions.getOrCreateByThread("cron:1", "dm", dmScope),
    scopeId: dmScope,
    capability: {
      actorId: alice.id,
      scopeId: dmScope,
      internalAudience: true,
      destination: { type: "slack", target: "C-G", audienceScopeId: scopeId("channel", "C-G") },
      exp: Date.now() + 60_000,
    },
    request: {
      surface: "cron",
      actor: alice,
      origin: {
        kind: "automation",
        destination: { type: "slack", target: "C-G", audienceScopeId: scopeId("channel", "C-G") },
      },
      conversation: { kind: "dm", threadRef: "cron:1", audience: [alice] },
    },
  });
  await assert.rejects(() => retargeted.search!({ query: "memo" }), /all-internal/);
});
