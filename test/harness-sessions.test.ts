import { channelPair, publicRoom, storeChannels } from "./support/directory-fixtures.ts";
import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mintCapabilityToken } from "../src/auth/capability-token.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { createServer } from "../src/api/server.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { personalScope, type ScopeId } from "../src/types.ts";
import { createMemoryDeliveryStore } from "../src/delivery/delivery-store.ts";
import { createHarnessSessions, type HarnessSession } from "../src/harness/harness-sessions.ts";
import { createIdempotencyStore } from "../src/idempotency/idempotency-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { createMemoryEventBus } from "../src/util/event-bus.ts";
import { scopeId, type TurnRequest } from "../src/types.ts";
import { testMap } from "./support/test-database.ts";

function setup(now = Date.now) {
  const calls: TurnRequest[] = [];
  const thread = { busy: false };
  const deliveries = createMemoryDeliveryStore();
  const store = testMap<HarnessSession>(["ownerScopeId"]);
  const harness = createHarnessSessions({
    store,
    now,
    deliveries,
    commandBus: createMemoryEventBus<{ id: string }>("harness commands"),
    eventBus: createMemoryEventBus<{ id: string }>("harness events"),
    busy: async () => thread.busy,
    bridgeSource: async () => "",
    longPollMs: 60_000,
    trigger: {
      deliveries,
      idempotency: createIdempotencyStore(testMap()),
      identity: createIdentityService(testMap(), { externalMembers: testMap() }),
      run: async (req) => {
        calls.push(req);
        return { status: "silent" };
      },
    },
  });
  const create = () =>
    harness.create({
      owner: "U1",
      createdBy: "U1",
      ownerScopeId: scopeId("personal", "U1"),
      destination: { type: "slack", target: "D1:1.1", audienceScopeId: scopeId("personal", "U1") },
      threadRef: "thread-1",
      harness: "claude-code",
      purpose: "fix the flaky test",
    });
  const sync = async (id: string, events: Array<{ seq: number; kind: string; [k: string]: unknown }>) =>
    harness.sync((await harness.get(id))!, {
      events: events.map((e) => ({ at: 1, ...e })),
      commandCursor: 0,
      wait: false,
    });
  return { harness, calls, deliveries, create, store, thread, sync };
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
};

test("a bridge sync acks its events once, wakes the conversation on a question and hands back commands", async () => {
  const { harness, calls, deliveries, create } = setup();
  const s = await create();
  const events = [
    { seq: 1, at: 1, kind: "started", sessionId: "cc-1" },
    { seq: 2, at: 2, kind: "progress", tool: "AskUserQuestion", input: { questions: [{ question: "Which test?" }] } },
    { seq: 3, at: 3, kind: "question", requestId: "r1", tool: "AskUserQuestion", questions: [] },
  ];
  assert.deepEqual(await harness.sync((await harness.get(s.id))!, { events, commandCursor: 0, wait: false }), {
    harness: "claude-code",
    ackedSeq: 3,
    commands: [],
  });
  await until(() => calls.length > 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.conversation.threadRef, "thread-1");
  assert.match(calls[0]!.text, /Which test\?/);

  const waiting = harness.sync((await harness.get(s.id))!, { events, commandCursor: 0, wait: true });
  await new Promise((r) => setTimeout(r, 100));
  await harness.command(s.id, { type: "answer", requestId: "r1", answers: { q: "yes" }, by: "U1" });
  assert.equal((await waiting)?.commands.length, 1);
  const replay = await harness.sync((await harness.get(s.id))!, { events: [], commandCursor: 0, wait: true });
  assert.equal(calls.length, 1);
  assert.deepEqual(
    replay?.commands.map((c) => [c.seq, c.type, c.requestId]),
    [[1, "answer", "r1"]],
  );
  assert.deepEqual(
    (await harness.sync((await harness.get(s.id))!, { events: [], commandCursor: 1, wait: false }))?.commands,
    [],
  );

  const session = await harness.get(s.id);
  assert.equal(session?.state, "waiting");
  assert.equal(session?.nativeSessionId, "cc-1");
  assert.equal(session?.wakes.length, 0);
  const [status] = await deliveries.pending("slack");
  assert.match(status!.text, /waiting on an answer · [^\n]*\n_company models_\n> AskUserQuestion Which test\?$/);
  await deliveries.ack(status!.id, Date.now(), 1, "9.9");
  await harness.sync((await harness.get(s.id))!, {
    events: [{ seq: 4, at: 4, kind: "turn_done" }],
    commandCursor: 1,
    wait: false,
  });
  const [edit] = await deliveries.pending("slack");
  assert.equal(edit?.destination.edit?.messageTs, "9.9");
});

test("a long tool input reaches a waiting reader clipped but still structured", async () => {
  const { harness, create, sync } = setup();
  const s = await create();
  const content = "x".repeat(5_000);
  await sync(s.id, [{ seq: 1, kind: "progress", tool: "Write", input: { file_path: "a.ts", content } }]);
  const [progress] = (await harness.wait(s.id, 0, 0))!.events;
  assert.deepEqual(progress!.input, { file_path: "a.ts", content: `${content.slice(0, 200)}…` });
  assert.equal(progress!.inputTruncated, true);
});

test("events after a gap wait for the missing ones, and an exit ends the session", async () => {
  const { harness, create } = setup();
  const s = await create();
  const gap = await harness.sync((await harness.get(s.id))!, {
    events: [{ seq: 2, at: 2, kind: "progress" }],
    commandCursor: 0,
    wait: false,
  });
  assert.equal(gap?.ackedSeq, 0);
  const exited = [
    { seq: 1, at: 1, kind: "started" },
    { seq: 2, at: 2, kind: "exited" },
  ];
  assert.equal(
    (await harness.sync((await harness.get(s.id))!, { events: exited, commandCursor: 0, wait: false }))?.ackedSeq,
    2,
  );
  assert.equal(await harness.command(s.id, { type: "send", text: "more", by: "U1" }), null);
  assert.deepEqual(await harness.list(scopeId("personal", "U1")), []);
});

test("Antigravity starts only from the person's own 1:1, on a computer it owns, and never gets a model token", async (t) => {
  const SECRET = "synthetic-harness-route-signing-key";
  const built = buildApp(testConfig({ signingSecret: SECRET }));
  await storeChannels(built.directory, [publicRoom("C1", "room")], [channelPair("C1", "U1")]);
  const mine = await built.sandboxResources.create("U1", personalScope("U1"), "sprites", "mine");
  await built.sandboxResources.setDefault("U1", personalScope("U1"), mine.id);
  const room = await built.sandboxResources.create("U1", "channel:C1", "sprites", "room");
  await built.sandboxResources.setDefault("U1", "channel:C1", room.id);
  const server = createServer(built.app, {
    ...testCore(built),
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    signingSecret: SECRET,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    built.scheduler.stop();
    await built.runtime.stop();
  });
  const create = async (scope: ScopeId, body: Record<string, unknown>, claims = {}, path = "/v1/harness-sessions") => {
    const token = await mintCapabilityToken(
      {
        actorId: "U1",
        scopeId: scope,
        audienceScopeId: scope,
        internalAudience: true,
        personAuthority: true,
        threadRef: "thread-1",
        exp: Date.now() + 600_000,
        ...claims,
      },
      SECRET,
    );
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method: "POST",
      headers: { "x-agent-capability": token, "content-type": "application/json" },
      body: JSON.stringify(path.endsWith("/commands") ? body : { purpose: "fix the test", cwd: "/work", ...body }),
    });
    const text = await res.text();
    const reply = res.headers.get("content-type")?.includes("json")
      ? (JSON.parse(text) as { session?: HarnessSession; error?: string })
      : {};
    return { status: res.status, sessionId: text.match(/harness session (\S+)"/)?.[1], script: text, ...reply };
  };

  const own = await create(personalScope("U1"), { harness: "antigravity" });
  assert.equal(own.status, 201);
  const ownSession = (await built.harness.get(own.sessionId!))!;
  assert.equal(ownSession.harness, "antigravity");
  assert.doesNotMatch(own.script!, /--model-token/);
  const commands = `/v1/harness-sessions/${own.sessionId}/commands`;
  const prompt = { type: "send", text: "go" };
  assert.equal(
    (await create(personalScope("U1"), prompt, { personAuthority: false }, commands)).error,
    "personal_conversation_required",
  );
  assert.equal((await create(personalScope("U1"), prompt, {}, commands)).status, 201);
  assert.equal(
    (await create(personalScope("U1"), { harness: "antigravity" }, { internalAudience: false })).error,
    "internal_audience_required",
  );
  assert.equal((await create("channel:C1", { harness: "antigravity" })).error, "personal_conversation_required");
  assert.equal(
    (await create(personalScope("U1"), { harness: "antigravity" }, { personAuthority: false })).error,
    "personal_conversation_required",
  );
  assert.equal(
    (await create(personalScope("U1"), { harness: "antigravity", sandboxId: room.id })).error,
    "personal_computer_required",
  );
  const claude = await create("channel:C1", { model: "m", smallModel: "m" });
  assert.equal(claude.status, 201);
  assert.match(claude.script!, /--model-token/);
  assert.equal((await create("channel:C1", {})).status, 400);
});

test("the sweep fires a wake a crash left unfired and drops ended and never-started sessions", async () => {
  let clock = 1_000;
  const { harness, calls, create, store } = setup(() => clock);
  const s = await create();
  const exited = { seq: 1, at: clock, kind: "exited" };
  await store.merge(s.id, {
    enabled: false,
    ackedSeq: 1,
    wakes: [{ seq: 1, at: clock, from: 1, events: [exited], firedAt: clock }],
  });
  const idle = await create();
  await harness.sweep();
  assert.equal(calls.length, 0);
  clock += 6 * 60_000;
  await harness.sweep();
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.text, /exited/);
  assert.equal(await harness.get(s.id), null);
  assert.ok(await harness.get(idle.id));
  clock += 60 * 60_000;
  await harness.sweep();
  assert.equal(calls.length, 2);
  assert.match(calls[1]!.text, /never connected/);
  assert.equal(await harness.get(idle.id), null);
});

test("news that arrives while the conversation is busy wakes it once when it frees, unless a wait already saw it", async () => {
  const { harness, calls, create, thread, sync } = setup();
  const s = await create();
  thread.busy = true;
  await sync(s.id, [{ seq: 1, kind: "connected" }]);
  assert.equal((await harness.get(s.id))?.state, "ready");
  await sync(s.id, [
    { seq: 2, kind: "started" },
    { seq: 3, kind: "turn_done" },
  ]);
  await sync(s.id, [{ seq: 4, kind: "question", requestId: "r1", tool: "AskUserQuestion" }]);
  await harness.sweep();
  assert.equal(calls.length, 0);
  thread.busy = false;
  await harness.threadFreed("thread-1");
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.text, /turn_done[\s\S]*question/);

  thread.busy = true;
  await sync(s.id, [{ seq: 5, kind: "answered", requestId: "r1" }]);
  const waited = harness.wait(s.id, undefined, 5_000);
  await sync(s.id, [{ seq: 6, kind: "turn_done" }]);
  const { events, timedOut } = (await waited)!;
  assert.deepEqual([events.map((e) => e.kind), timedOut], [["answered", "turn_done"], false]);
  thread.busy = false;
  await harness.sweep();
  assert.equal(calls.length, 1);
  assert.equal((await harness.wait(s.id, undefined, 0))?.timedOut, true);
});

test("a session QM stops ends without waking it", async () => {
  const { harness, calls, create, sync } = setup();
  const s = await create();
  await sync(s.id, [{ seq: 1, kind: "connected" }]);
  await harness.command(s.id, { type: "stop", by: "U1" });
  await sync(s.id, [{ seq: 2, kind: "exited", reason: "stopped" }]);
  await harness.sweep();
  assert.equal(calls.length, 0);
  assert.equal(await harness.get(s.id), null);
});
