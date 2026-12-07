import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import { mintSignedPayload } from "../src/auth/signed-token.ts";
import { signedRequestHeaders } from "../plugins/chassis/src/source-auth-sign.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, testCore } from "./support/build-app.ts";
import { SideChatAnchorError } from "../src/api/app-types.ts";
import type { TurnRequest } from "../src/types.ts";
import { isUserItem, type Item } from "../src/sessions/items.ts";
import { testConfig } from "./support/test-config.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";

function freshApp() {
  const dataDir = mkdtempSync(join(tmpdir(), "ap-fork-"));
  return buildApp(testConfig({ dataDir }));
}

const actor = { externalId: "U1" };
function dm(text: string, thread: string): TurnRequest {
  return { surface: "test", actor, conversation: { kind: "dm", threadRef: thread }, text };
}

test("forking copies the transcript into a fresh independent web session", async () => {
  const { app, sessions } = freshApp();
  await app.turn(dm("First question about deploys", "web:U1:f1"));
  const r2 = await app.turn(dm("Second question about rollbacks", "web:U1:f1"));
  const sid = r2.sessionId!;
  const source = (await app.getSession(sid))!;

  const fork = await app.forkSession(sid, "U1");
  assert.ok(fork, "participant can fork");
  assert.notEqual(fork.session.id, sid);
  assert.ok(fork.session.threadRef.startsWith("web:U1:"), "fork lives on a fresh web thread");
  assert.equal(fork.session.surface, "web");
  assert.notEqual(fork.session.threadRef, source.session.threadRef);
  assert.equal(fork.session.scopeId, source.session.scopeId);
  const stored = await Promise.all(
    source.items.map(async (e) => (await app.getSessionItemForViewer(sid, "U1", e.seq))!.item),
  );
  const columns = ({ sessionId: _sessionId, createdAt: _createdAt, ...item }: Item) => item;
  assert.deepEqual(
    fork.items.map(columns),
    stored.map(columns),
    "the fork copies whole stored items, model context included, not the trimmed view",
  );
  assert.deepEqual(fork.session.forkedFrom, { sessionId: sid, title: source.session.title ?? null });
  assert.equal(fork.session.forkBoundarySeq, fork.items.at(-1)?.seq);

  const mine = await app.listSessions({ actorId: "U1" });
  assert.ok(mine.some((s) => s.id === fork.session.id));
  const forkItems = await sessions.getItems(fork.session.id);
  assert.deepEqual(forkItems, fork.items);
  const sourceItems = await sessions.getItems(sid);
  assert.deepEqual(forkItems.map(columns), sourceItems.map(columns), "the fork copies every stored column");
  assert.ok(
    forkItems.some((item) => item.kind === "UserMessage" && item.author === "U1"),
    "the fork keeps message authors",
  );
});

test("upToSeq truncates the copy at the cut point", async () => {
  const { app, sessions } = freshApp();
  await app.turn(dm("Keep this turn", "web:U1:f2"));
  const r2 = await app.turn(dm("Drop this turn", "web:U1:f2"));
  const sid = r2.sessionId!;
  const { items } = (await app.getSession(sid))!;
  const secondUser = items.filter(isUserItem)[1]!;
  const reply = items.find((item) => item.kind === "AgentMessage" && item.seq < secondUser.seq)!;
  await sessions.appendEdit(
    { sessionId: sid },
    { kind: "Retraction", targetSeq: reply.seq, body: { action: "edited", text: "Kept, edited later" } },
    reply.seq,
  );

  const fork = await app.forkSession(sid, "U1", { upToSeq: secondUser.seq - 1 });
  assert.ok(fork);
  assert.ok(fork.items.length > 0, "the first turn is kept");
  const copiedTexts = fork.items.filter(isUserItem).map((e) => e.text ?? "");
  assert.ok(copiedTexts.some((t) => t.includes("Keep this turn")));
  assert.ok(!copiedTexts.some((t) => t.includes("Drop this turn")));
  assert.equal(fork.items.find((item) => item.kind === "Retraction")?.body.text, "Kept, edited later");
  assert.equal(fork.session.forkBoundarySeq, fork.items.at(-1)?.seq);
});

test("a single-entry fork (boundary seq 0) still records provenance", async () => {
  const { app } = freshApp();
  const r = await app.turn(dm("Only the opening message survives the cut", "web:U1:seq0"));
  const sid = r.sessionId!;
  const first = (await app.getSession(sid))!.items[0]!;
  const fork = await app.forkSession(sid, "U1", { upToSeq: first.seq });
  assert.ok(fork);
  assert.equal(fork.items.length, 1);
  assert.equal(fork.items[0]!.seq, 0, "entry seqs are 0-based");
  assert.deepEqual(fork.session.forkedFrom, {
    sessionId: sid,
    title: (await app.getSession(sid))!.session.title ?? null,
  });
  assert.equal(fork.session.forkBoundarySeq, 0);
});

test("an empty fork has no provenance", async () => {
  const { app } = freshApp();
  const r = await app.turn(dm("Nothing before zero", "web:U1:empty"));
  const fork = await app.forkSession(r.sessionId!, "U1", { upToSeq: -1 });
  assert.ok(fork);
  assert.equal(fork.items.length, 0);
  assert.equal(fork.session.forkedFrom, undefined);
  assert.equal(fork.session.forkBoundarySeq, undefined);
});

test("the fork inherits a marked title and the original keeps its own history", async () => {
  const { app } = freshApp();
  const r = await app.turn(dm("Plan the database migration", "web:U1:f3"));
  const sid = r.sessionId!;
  await app.updateSession(sid, { actorId: "U1" }, { title: "Migration plan" });

  const fork = (await app.forkSession(sid, "U1"))!;
  const before = (await app.getSession(sid))!.items.length;
  await app.turn(dm("A follow-up only in the fork", fork.session.threadRef));
  assert.equal((await app.getSession(sid))!.items.length, before, "turns on the fork do not touch the source");
  const forkTitle = (await app.getSession(fork.session.id))!.session.title;
  assert.equal(forkTitle, "Chat: Plan the database migration (fork)");
});

test("only the fork's first turn tells the agent where it was forked from", async () => {
  const { app, sessions } = freshApp();
  const sid = (await app.turn(dm("Plan the release", "web:U1:note"))).sessionId!;
  const fork = (await app.forkSession(sid, "U1"))!;
  await app.turn(dm("Just the changelog part", fork.session.threadRef));
  await app.turn(dm("Now the blog post", fork.session.threadRef));
  const noted = (await sessions.getItems(fork.session.id))
    .filter((item) => isUserItem(item) && item.seq > fork.session.forkBoundarySeq!)
    .map((item) => String(item.body.environment).includes(`fork of session ${sid}`));
  assert.deepEqual(noted, [true, false]);
});

test("a stranger cannot fork someone else's conversation", async () => {
  const { app } = freshApp();
  const r = await app.turn(dm("Private planning", "web:U1:f4"));
  assert.equal(await app.forkSession(r.sessionId!, "intruder"), null);
  assert.equal(await app.forkSession("does-not-exist", "U1"), null);
});

test("retired project sessions remain readable but cannot seed a new conversation", async () => {
  const config = testConfig();
  const { app, sessions } = buildApp(config);
  const db = createPgPool(config.databaseUrl!);
  const scope = "group:web-project-retired";
  try {
    await db.q(
      "INSERT INTO sessions(id,type,scope_id,thread_ref,created_at) VALUES ('old-child','group',$1,'agent:main:subagent:retired',1)",
      [scope],
    );
    await sessions.addParticipant("old-child", "U1");
    const original = await sessions.get("old-child");
    assert.equal(original?.scopeId, scope);
    assert.equal(await app.forkSession("old-child", "U1"), null);
    assert.equal(await app.spawnSession("U1", { scopeId: scope }), null);
    await assert.rejects(sessions.getOrCreateByThread("web:U1:new", "group", scope));
    await assert.rejects(sessions.ensureWebHomes([{ threadRef: "web:U1:direct", scopeId: scope, principalId: "U1" }]));
    assert.deepEqual(await sessions.get("old-child"), original);
    assert.equal((await db.q("SELECT count(*)::int AS n FROM sessions WHERE scope_id=$1", [scope]))[0]?.n, 1);
  } finally {
    await db.close();
  }
});

test("side chats preserve their anchor, stay out of session pages, expand in place, and list a queued question as working", async () => {
  const { app, sessions, runs } = freshApp();
  const result = await app.turn(dm("Explain shared queues", "web:U1:side-chat"));
  const source = (await app.getSession(result.sessionId!))!;
  const entry = source.items[0]!;
  const fork = await app.forkSession(source.session.id, "U1", {
    upToSeq: source.items.at(-1)!.seq,
    sideChat: { entrySeq: entry.seq, quote: "shared queues", occurrence: 0 },
  });
  assert.ok(fork);
  assert.deepEqual(fork.session.sideChat, {
    entrySeq: entry.seq,
    quote: "shared queues",
    occurrence: 0,
    expanded: false,
  });
  assert.deepEqual(await app.sideChats("U1", source.session.id), []);
  await app.turn(dm("Explain that passage", fork.session.threadRef));
  assert.equal((await app.sideChats("U1", source.session.id))![0]!.id, fork.session.id);
  assert.equal(await app.sideChats("stranger", source.session.id), null);
  assert.equal(await app.expandSideChat("stranger", fork.session.id), null);
  const page = await app.listSessionPage("U1", { limit: 50 });
  assert.ok(!page.sessions.some((session) => session.id === fork.session.id));
  const before = await sessions.getItems(fork.session.id);
  const expanded = await app.expandSideChat("U1", fork.session.id);
  assert.equal(expanded?.id, fork.session.id);
  assert.equal(expanded?.sideChat?.expanded, true);
  assert.deepEqual(await sessions.getItems(fork.session.id), before);
  assert.ok(
    (await app.listSessionPage("U1", { limit: 50 })).sessions.some((session) => session.id === fork.session.id),
  );
  assert.equal((await app.sideChats("U1", source.session.id))![0]!.sideChat?.expanded, true);
  assert.equal((await app.sideChats("U1", source.session.id))![0]!.working, undefined);
  const actor = { id: "internal:U1", type: "internal" as const };
  const conversation = { kind: "dm" as const, threadRef: fork.session.threadRef, audience: [actor] };
  const request = { actor, conversation, origin: { kind: "direct" as const }, text: "Keep going" };
  const queued = (await app.forkSession(source.session.id, "U1", {
    upToSeq: source.items.at(-1)!.seq,
    sideChat: { entrySeq: entry.seq, quote: "queues", occurrence: 0 },
  }))!.session;
  const { run } = await runs.enqueue({
    sessionId: queued.threadRef,
    request: { ...request, conversation: { ...conversation, threadRef: queued.threadRef } },
  });
  const row = (await app.sideChats("U1", source.session.id))!.find((chat) => chat.id === queued.id);
  assert.deepEqual([row?.working, row?.workingSince], [true, run.startedAt ?? run.createdAt]);
  const opened = (await app.getSessionForViewer(queued.id, { actorId: "U1" }))!.session;
  assert.deepEqual([opened.working, opened.workingSince], [true, run.startedAt ?? run.createdAt]);
});

test("side chats reject missing anchors and anchors beyond the fork boundary", async () => {
  const { app } = freshApp();
  const result = await app.turn(dm("Explain shared queues", "web:U1:bad-side-chat"));
  const source = (await app.getSession(result.sessionId!))!;
  const last = source.items.at(-1)!.seq;
  for (const occurrence of [undefined, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(
      app.forkSession(source.session.id, "U1", {
        sideChat: { entrySeq: 0, quote: "shared queues", occurrence: occurrence as number },
      }),
      SideChatAnchorError,
    );
  }
  await assert.rejects(
    app.forkSession(source.session.id, "U1", {
      upToSeq: last,
      sideChat: { entrySeq: last + 1, quote: "not visible", occurrence: 0 },
    }),
    SideChatAnchorError,
  );
  await assert.rejects(
    app.forkSession(source.session.id, "U1", {
      upToSeq: last,
      sideChat: { entrySeq: 0, quote: " ", occurrence: 0 },
    }),
    SideChatAnchorError,
  );
});

test("side-chat reads bind the query principal to the authenticated portal identity", async () => {
  const { app } = freshApp();
  const result = await app.turn(dm("Explain shared queues", "web:U1:side-chat-auth"));
  const fork = await app.forkSession(result.sessionId!, "U1", {
    sideChat: { entrySeq: 0, quote: "shared queues", occurrence: 0 },
  });
  assert.ok(fork);
  await app.turn(dm("Explain that passage", fork.session.threadRef));
  const sourceSecret = "side-chat-source-secret-for-http-tests";
  const identitySecret = "side-chat-identity-secret-for-http-tests";
  const server = createServer(app, {
    ...testCore(),
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    signingSecret: sourceSecret,
    capabilitySecret: "side-chat-capability-secret-for-http-tests",
    portalIdentitySecret: identitySecret,
    production: true,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const read = async (principal: string, actor?: string) => {
    const path = `/v1/sessions/${result.sessionId}/side-chats?principalId=${principal}&nonce=${crypto.randomUUID()}`;
    return fetch(base + path, {
      headers: {
        ...signedRequestHeaders(sourceSecret, "GET", path),
        ...(actor
          ? { "x-portal-identity": await mintSignedPayload({ p: actor, exp: Date.now() + 60_000 }, identitySecret) }
          : {}),
      },
    });
  };
  try {
    const response = await read("U1", "U1");
    assert.equal(response.status, 200);
    const body = (await response.json()) as { sessions: { id: string }[] };
    assert.deepEqual(
      body.sessions.map((session) => session.id),
      [fork.session.id],
    );
    assert.equal((await read("U1", "U2")).status, 403);
    assert.equal((await read("U1")).status, 401);
    assert.equal((await read("U2", "U2")).status, 404);
    const forkPath = `/v1/sessions/${result.sessionId}/fork?nonce=${crypto.randomUUID()}`;
    const forkBody = JSON.stringify({
      principalId: "U1",
      sideChat: { entrySeq: 999, quote: "shared queues", occurrence: 0 },
    });
    const rejected = await fetch(base + forkPath, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...signedRequestHeaders(sourceSecret, "POST", forkPath, forkBody),
        "x-portal-identity": await mintSignedPayload({ p: "U1", exp: Date.now() + 60_000 }, identitySecret),
      },
      body: forkBody,
    });
    assert.equal(rejected.status, 400);
    assert.match(((await rejected.json()) as { message: string }).message, /forked range/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
