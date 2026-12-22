import { groupPair, seedGroups, seedMembers, testMember } from "./support/directory-fixtures.ts";
import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { testSessionSyscalls as createSessionSyscalls } from "./support/session-syscalls.ts";
import { createSessionMailbox, type SessionMessage } from "../src/sessions/session-mailbox.ts";
import { scopeId, type Principal } from "../src/types.ts";
import { testAdvisoryLock, testMap, testDatabaseUrl } from "./support/test-database.ts";
import { createPostgresRunStore } from "../src/runs/postgres-run-store.ts";
import { createPostgresRunSignalStore } from "../src/runs/postgres-run-signal-store.ts";

const alice: Principal = { id: "alice@example.com", type: "internal" };
const bob: Principal = { id: "bob@example.com", type: "internal" };

test("session search reuses indexed search with participant intersection and bounded references", async () => {
  const { app, sessions } = buildApp(
    testConfig({ dataDir: mkdtempSync(join(tmpdir(), "session-search-tool-")), publicWebUrl: "https://qm.example" }),
  );
  const scope = scopeId("group", "room");
  await seedMembers(app, [testMember(alice.id, "Alice")]);
  await seedGroups(app, [groupPair("room", alice.id)], Date.now(), ["room"], ["room"]);
  const current = await sessions.getOrCreateByThread("web:room", "group", scope);
  const source = await sessions.getOrCreateByThread("slack:room:source", "group", scope, undefined, "slack");
  await sessions.addParticipant(source.id, alice.id);
  const writer = { sessionId: source.id };
  await sessions.append(writer, {
    kind: "UserMessage",
    text: "memo before Bob joined",
  });
  await sessions.addParticipant(source.id, bob.id);
  const shared = await sessions.append(writer, {
    kind: "UserMessage",
    text: "memo shared",
  });
  const { runs } = createPostgresRunStore(testDatabaseUrl());
  let members: Principal[] | undefined;
  const signals = createPostgresRunSignalStore(testDatabaseUrl());
  const factory = createSessionSyscalls({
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
    roomAudience: async (cap) => ({
      internalRoom: cap.internalAudience === true && !members?.some((p) => p.type !== "internal"),
      members: members ?? cap.members ?? [alice],
    }),
    conversations: {
      list: async () => [],
      start: async () => ({ error: "unused" }),
      search: (input) => app.searchConversations(input),
    },
  });
  const tools = factory.forTurn({
    session: current,
    scopeId: scope,
    request: {
      surface: "web",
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
  members = [alice];
  assert.equal((await tools.search!({ query: "memo" })).hits.length, 2);
  assert.equal((await tools.search!({ query: "memo", limit: 1 })).hits.length, 1);
  members = [bob, { id: "outsider@example.com", type: "internal" }];
  assert.deepEqual((await tools.search!({ query: "memo" })).hits, []);
  members = [alice, { id: "guest@ext.test", type: "guest" }];
  await assert.rejects(() => tools.search!({ query: "memo" }), /all-internal/);
  members = undefined;
  const dmScope = scopeId("personal", alice.id);
  const retargeted = factory.forTurn({
    session: await sessions.getOrCreateByThread("cron:1", "dm", dmScope),
    scopeId: dmScope,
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
