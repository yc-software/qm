import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/api/app.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { type DurableMap } from "../src/persistence/durable-map.ts";
import type { PendingApprovalRecord } from "../src/types.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testDatabaseUrl, testMap } from "./support/test-database.ts";
import { testRuns } from "./support/live-run.ts";
import { testTenant } from "./support/test-tenant.ts";
import pg from "pg";
import { personalScope } from "../src/types.ts";

const approval = (sessionId: string, actor: string, command: string, blocksInput = true): PendingApprovalRecord => ({
  sessionId,
  command,
  createdAt: 1,
  blocksInput,
  request: {
    surface: "web",
    actor: { externalId: actor },
    conversation: { kind: "dm", threadRef: `dm:${actor}` },
    text: command,
  },
});

test("session approvals are read by session id, never by scanning every approval", async () => {
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const mine = await sessions.getOrCreateByThread("dm:alice:t1", "dm", personalScope("alice"));
  const other = await sessions.getOrCreateByThread("dm:bob:t1", "dm", personalScope("bob"));
  await sessions.addParticipant(mine.id, "alice");
  await sessions.addParticipant(mine.id, "bob");
  const backing = testMap<PendingApprovalRecord>();
  await backing.put("a-blocking", approval(mine.id, "alice", "git push --force"));
  await backing.put("a-input", approval(mine.id, "alice", "ask", false));
  await backing.put("b-blocking", approval(other.id, "bob", "rm -rf /"));
  await backing.put("orphan", approval("no-such-session", "alice", "noop"));
  await backing.put("unicode", approval("sesión-ü", "alice", "echo"));
  const expectedFromFullScan = (await backing.entries()).filter(([, r]) => r.sessionId === mine.id).map(([id]) => id);

  let fullReads = 0;
  const approvals: DurableMap<PendingApprovalRecord> = {
    ...backing,
    async entries() {
      fullReads++;
      return backing.entries();
    },
    async all() {
      fullReads++;
      return backing.all();
    },
  };
  const app = createApp({
    sessions,
    approvals,
    runs: testRuns(),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
  } as unknown as Parameters<typeof createApp>[0]);

  const listed = await app.listSessionApprovals(testTenant, mine.id, "alice");
  assert.deepEqual(
    listed.map((a) => a.requestId),
    expectedFromFullScan,
    "the filtered read returns exactly what the old full scan + filter did",
  );
  assert.deepEqual(
    listed.map((a) => a.blocksInput),
    [true, false],
  );
  assert.deepEqual(await app.listSessionApprovals(testTenant, mine.id, "bob"), [], "viewer visibility still applies");

  const blocking = await app.pendingApprovalForThread(mine.threadRef);
  assert.equal(blocking?.status, "pending_approval");
  assert.deepEqual(
    blocking?.pendingApprovals?.map((a) => a.requestId),
    ["a-blocking"],
    "blockingOnly still drops non-blocking approvals",
  );
  assert.equal(fullReads, 0, "no caller read the whole approvals map");
});

test("a reply that declines the blocking approvals ends their wait while its run is on its way", async () => {
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const chat = await sessions.getOrCreateByThread("web:alice:reply-declines", "dm", personalScope("alice"));
  await sessions.addParticipant(chat.id, "alice");
  const approvals = testMap<PendingApprovalRecord>();
  const runs = testRuns();
  await approvals.put("blocking", approval(chat.id, "alice", "deploy"));
  await approvals.put("input", approval(chat.id, "alice", "ask", false));
  const app = createApp({
    sessions,
    approvals,
    runs,
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
  } as unknown as Parameters<typeof createApp>[0]);
  const awaiting = async () =>
    (await app.listSessionApprovals(testTenant, chat.id, "alice")).map((a) => a.requestId).sort();
  const reply = (id: string) => {
    const actor = { id, type: "internal" as const };
    const conversation = { kind: "dm" as const, threadRef: chat.threadRef, audience: [actor] };
    const request = { actor, conversation, origin: { kind: "human" as const }, text: "use staging" };
    return runs.enqueue({ sessionId: chat.threadRef, request: { ...request, declinePendingApprovals: true } });
  };

  await reply("bob");
  assert.deepEqual(await awaiting(), ["blocking", "input"], "another person's reply declines none of them");
  const { run } = await reply("alice");
  assert.deepEqual(await awaiting(), ["input"], "the reply's run declines the blocking one");
  await approvals.put("later", { ...approval(chat.id, "alice", "publish"), createdAt: run.createdAt + 1 });
  assert.deepEqual(await awaiting(), ["input", "later"], "a request raised after the reply waits");
});

test("a parent lists its descendants' approvals without blocking its own replies or disclosing another actor's", async () => {
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const parent = await sessions.getOrCreateByThread("web:alice:parent", "dm", personalScope("alice"));
  const child = await sessions.getOrCreateByThread("agent:main:subagent:child", "dm", personalScope("alice"));
  const grandchild = await sessions.getOrCreateByThread("agent:main:subagent:grandchild", "dm", personalScope("alice"));
  const closed = await sessions.getOrCreateByThread("agent:main:subagent:closed", "dm", personalScope("alice"));
  await sessions.setParentSession(child.id, parent.id);
  await sessions.setParentSession(grandchild.id, child.id);
  await sessions.setParentSession(closed.id, parent.id);
  await sessions.addParticipant(parent.id, "alice");
  await sessions.addParticipant(child.id, "alice");
  await sessions.addParticipant(grandchild.id, "alice");
  const approvals = testMap<PendingApprovalRecord>();
  const runs = testRuns();
  await approvals.put("child-approval", approval(child.id, "alice", "install package"));
  await approvals.put("grandchild-approval", approval(grandchild.id, "alice", "run migration"));
  await approvals.put("someone-else", approval(child.id, "bob", "read private file"));
  await approvals.put("no-longer-a-participant", approval(closed.id, "alice", "deploy"));
  const app = createApp({
    sessions,
    approvals,
    runs,
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
  } as unknown as Parameters<typeof createApp>[0]);

  const listed = await app.listSessionApprovals(testTenant, parent.id, "alice");
  assert.deepEqual(
    listed.map((a) => a.requestId),
    ["child-approval", "grandchild-approval"],
  );
  assert.ok(listed.every((a) => a.blocksInput === false && a.subagent === "Subagent"));
  assert.deepEqual(await app.listSessionApprovals(testTenant, parent.id, "bob"), []);
  assert.equal(await app.pendingApprovalForThread(parent.threadRef, "alice"), null);

  const decide = (threadRef: string, requestId: string) => {
    const alice = { id: "alice", type: "internal" as const };
    const conversation = { kind: "dm" as const, threadRef, audience: [alice] };
    const request = { actor: alice, conversation, origin: { kind: "direct" as const }, text: "" };
    return runs.enqueue({ sessionId: threadRef, request: { ...request, approval: { requestId, approved: true } } });
  };
  const awaiting = async () => (await app.listSessionApprovals(testTenant, parent.id, "alice")).map((a) => a.requestId);
  const { run: decision } = await decide(grandchild.threadRef, "grandchild-approval");
  assert.deepEqual(await awaiting(), ["child-approval"], "a queued decision ends the wait for one");
  assert.deepEqual(await app.listSessionApprovals(testTenant, grandchild.id, "alice"), [], "in its asker's list too");
  const again = { ...approval(grandchild.id, "alice", "run migration"), createdAt: decision.createdAt + 1 };
  await approvals.put("grandchild-approval", again);
  assert.deepEqual(await awaiting(), ["child-approval", "grandchild-approval"], "the same request raised again waits");

  const queries = async (): Promise<number> => {
    let count = 0;
    const query = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: Parameters<typeof query>) {
      const sql = typeof args[0] === "string" ? args[0] : ((args[0] as { text?: string } | undefined)?.text ?? "");
      const statement = sql.trimStart().toUpperCase();
      if (!["BEGIN", "COMMIT", "ROLLBACK", "SELECT SET_CONFIG"].some((framing) => statement.startsWith(framing)))
        count++;
      return query.apply(this, args);
    } as typeof query;
    try {
      await app.listSessionApprovals(testTenant, parent.id, "alice");
      return count;
    } finally {
      pg.Client.prototype.query = query;
    }
  };
  const oneAsking = await queries();
  for (const name of ["second", "third"]) {
    const sibling = await sessions.getOrCreateByThread(`agent:main:subagent:${name}`, "dm", personalScope("alice"));
    await sessions.setParentSession(sibling.id, parent.id);
    await sessions.addParticipant(sibling.id, "alice");
    await approvals.put(`${name}-approval`, approval(sibling.id, "alice", "lint"));
  }
  assert.equal((await awaiting()).length, 4);
  assert.equal(await queries(), oneAsking, "the number of asking subagents does not change the query count");
});
