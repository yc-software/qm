import { test } from "node:test";
import assert from "node:assert/strict";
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
  assert.match(status!.text, /waiting on an answer · .*\n> AskUserQuestion Which test\?$/);
  await deliveries.ack(status!.id, Date.now(), 1, "9.9");
  await harness.sync((await harness.get(s.id))!, {
    events: [{ seq: 4, at: 4, kind: "turn_done" }],
    commandCursor: 1,
    wait: false,
  });
  const [edit] = await deliveries.pending("slack");
  assert.equal(edit?.destination.edit?.messageTs, "9.9");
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

test("the sweep fires a wake a crash left unfired, ends never-started sessions and drops ended ones after 30 days", async () => {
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
  assert.equal((await harness.get(s.id))?.endedAt, clock);
  clock += 60 * 60_000;
  await harness.sweep();
  assert.equal(calls.length, 2);
  assert.match(calls[1]!.text, /never connected/);
  assert.equal((await harness.get(idle.id))?.state, "exited");
  clock += 31 * 24 * 60 * 60_000;
  await harness.sweep();
  assert.deepEqual([await harness.get(s.id), await harness.get(idle.id)], [null, null]);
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

test("a session QM stops ends without waking it and keeps each turn's cost and tokens", async () => {
  const { harness, calls, create, sync, thread } = setup();
  const s = await create();
  thread.busy = true;
  const usage = (costUsd: number, inputTokens: number) => ({ costUsd, inputTokens, outputTokens: 10 });
  await sync(s.id, [
    { seq: 1, kind: "connected" },
    { seq: 2, kind: "turn_done", usage: usage(0.5, 100) },
    { seq: 3, kind: "turn_done", usage: usage(0.25, 40) },
  ]);
  await harness.wait(s.id, undefined, 0);
  thread.busy = false;
  await harness.command(s.id, { type: "stop", by: "U1" });
  await sync(s.id, [{ seq: 4, kind: "exited", reason: "stopped" }]);
  await harness.sweep();
  assert.equal(calls.length, 0);
  const ended = await harness.get(s.id);
  assert.deepEqual(
    [ended?.enabled, ended?.usage, ended?.turnUsage?.map((t) => [t.seq, t.costUsd])],
    [
      false,
      { costUsd: 0.75, inputTokens: 140, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, turns: 2 },
      [
        [2, 0.5],
        [3, 0.25],
      ],
    ],
  );
});
