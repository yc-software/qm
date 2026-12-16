import { after, test } from "node:test";
import assert from "node:assert/strict";
import { startSignalPoll, waitForClientResult, type RunSignalStore } from "../src/runs/run-signal-store.ts";
import { createPostgresRunSignalStore } from "../src/runs/postgres-run-signal-store.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testTenant } from "./support/test-tenant.ts";
import { takeSignals } from "./support/build-app.ts";

const stores: RunSignalStore[] = [];
const signalStore = (): RunSignalStore => {
  const store = createPostgresRunSignalStore(testDatabaseUrl());
  stores.push(store);
  return store;
};
after(() => Promise.allSettled(stores.map((store) => store.close?.())));

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 3_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await sleep(20);
  }
};

test("a late stop invalidates a chat claim and only one competing fresh claim can commit", async () => {
  const store = signalStore();
  const read = () => store.chatSignals(testTenant, ["original"], []);
  const before = await read();
  const claim = (snapshot: typeof before) =>
    store.claimChatMerge(testTenant, ["original"], [], snapshot, "chat-merge:original:example/app#1");
  await store.send("original", { kind: "steer", text: "yes", ts: "repeat" });
  assert.equal(await claim(before), "changed");
  const fresh = await read();
  assert.deepEqual((await Promise.all([claim(fresh), claim(fresh)])).sort(), ["claimed", "used"]);
  await store.send("original", { kind: "abort" });
  assert.equal(await claim(fresh), "changed");
});

test("store: send appends, pending reads in order, acknowledge consumes", async () => {
  const store = signalStore();
  await store.send("r1", { kind: "steer", text: "a", ts: "first" });
  await store.send("r1", { kind: "abort" });
  await store.send("other", { kind: "abort" });
  assert.deepEqual(
    (await store.chatSignals(testTenant, ["other", "r1"], [])).map((row) => row.kind),
    ["steer", "abort", "abort"],
  );
  const rows = await store.pending("r1");
  assert.deepEqual(
    rows.map((r) => r.signal.kind),
    ["steer", "abort"],
  );
  for (const row of rows) await store.acknowledge("r1", row.id);
  assert.deepEqual(await store.pending("r1"), [], "consumed — second read is empty");
  assert.equal((await store.pending("other")).length, 1, "other run unaffected");
  assert.deepEqual(
    (await store.chatSignals(testTenant, ["r1"], [])).map(({ kind, ts, pending }) => [kind, ts, pending]),
    [
      ["steer", "first", false],
      ["abort", null, false],
    ],
  );
});

test("startSignalPoll: a user stop outlives a lease-losing poller, is honored by the reclaiming poller, and dies with the terminal drain", async () => {
  const store = signalStore();
  await store.send("r1", { kind: "abort" });
  let loserAborts = 0;
  const loser = startSignalPoll(
    store,
    "r1",
    { onSteer: async () => {}, onAbort: async () => void loserAborts++ },
    { intervalMs: 20 },
  );
  await until(() => loserAborts >= 1);
  await loser();
  assert.deepEqual(
    (await store.pending("r1")).map((s) => s.signal.kind),
    ["abort"],
    "the losing poller did not consume the stop",
  );
  let reclaimerAborts = 0;
  const reclaimer = startSignalPoll(
    store,
    "r1",
    { onSteer: async () => {}, onAbort: async () => void reclaimerAborts++ },
    { intervalMs: 20 },
  );
  await until(() => reclaimerAborts >= 1);
  await reclaimer();
  assert.deepEqual(
    (await takeSignals(store, "r1")).map((s) => s.kind),
    ["abort"],
    "terminal completion consumes the stop",
  );
  assert.deepEqual(
    (await store.pendingRuns()).map((run) => run.id),
    [],
    "the stop does not outlive the run's terminal completion",
  );
});

test("startSignalPoll: a stop sent before the poll starts is delivered at once, and the next drain puts it ahead of a slow steer", async () => {
  const store = signalStore();
  let rings = 0;
  const stopCounting = store.onSignal("r-order", () => void rings++);
  await until(() => rings === 1);
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  await store.send("r-order", { kind: "steer", text: "screen me slowly" });
  await store.send("r-order", { kind: "abort" });
  await until(() => rings >= 3);
  const stop = startSignalPoll(
    store,
    "r-order",
    {
      onSteer: async () => {
        order.push("steer");
        await gate;
      },
      onAbort: async () => void order.push("abort"),
    },
    { intervalMs: 60_000 },
  );
  try {
    await until(() => order.length >= 1);
    await sleep(50);
    assert.deepEqual(order, ["abort"], "starting the poll delivers the waiting stop and leaves the steer queued");
    await store.send("r-order", { kind: "client_result", callId: "doorbell" });
    await until(() => order.includes("steer"));
    assert.deepEqual(order, ["abort", "abort", "steer"], "the drain delivers the stop before the slow steer");
  } finally {
    release();
    await stop();
    stopCounting();
  }
});

test("startSignalPoll: stopping the poll waits for a stop check that is still in flight", async () => {
  const store = signalStore();
  await store.send("r-late", { kind: "abort" });
  const slow: RunSignalStore = {
    ...store,
    pending: async (runId) => {
      await sleep(100);
      return store.pending(runId);
    },
  };
  let aborts = 0;
  const stop = startSignalPoll(
    slow,
    "r-late",
    { onSteer: async () => {}, onAbort: async () => void aborts++ },
    { intervalMs: 60_000 },
  );
  await stop();
  const deliveredBeforeStopReturned = aborts;
  await sleep(250);
  assert.deepEqual(
    [deliveredBeforeStopReturned, aborts],
    [1, 1],
    "the stop is delivered before the poll reports stopped, and nothing runs afterwards",
  );
});

test("startSignalPoll: a stop that arrives during a steer's intake goes ahead of the next steer", async () => {
  const store = signalStore();
  const order: string[] = [];
  await store.send("r-late", { kind: "steer", text: "first" });
  await store.send("r-late", { kind: "steer", text: "second" });
  const stop = startSignalPoll(
    store,
    "r-late",
    {
      onSteer: async (text) => {
        order.push(text);
        if (text === "first") await store.send("r-late", { kind: "abort" });
      },
      onAbort: async () => void order.push("abort"),
    },
    { intervalMs: 60_000 },
  );
  try {
    await until(() => order.includes("second"), 500);
    assert.deepEqual(order.slice(0, 3), ["first", "abort", "second"]);
  } finally {
    await stop();
  }
});

test("startSignalPoll: repeated stops in one drain collapse to one onAbort; the still-pending stop re-delivers on the next drain", async () => {
  const store = signalStore();
  const steered: string[] = [];
  let aborts = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => (releaseFirst = r));
  const stop = startSignalPoll(
    store,
    "r1",
    {
      onSteer: async (text) => {
        steered.push(text);
        if (text === "first") await firstGate;
      },
      onAbort: async () => void aborts++,
    },
    { intervalMs: 60_000 },
  );
  try {
    await store.send("r1", { kind: "steer", text: "first" });
    await until(() => steered.length === 1);
    await store.send("r1", { kind: "abort" });
    await store.send("r1", { kind: "abort" });
    await until(() => aborts === 1, 500);
    await sleep(50);
    assert.equal(aborts, 1, "one drain delivers a batch of stops once, without waiting for the steer in progress");
    releaseFirst();
    await until(() => aborts === 2, 500);
    await store.send("r1", { kind: "steer", text: "second" });
    await until(() => steered.length === 2, 500);
    await until(() => aborts === 3, 500);
    assert.deepEqual(steered, ["first", "second"], "steers still flow while a stop is pending");
  } finally {
    await stop();
  }
  await takeSignals(store, "r1");
  assert.deepEqual(
    (await store.pendingRuns()).map((run) => run.id),
    [],
  );
});

test("startSignalPoll: a stop whose delivery throws is retried on the next drain instead of being lost", async () => {
  const store = signalStore();
  let attempts = 0;
  const stop = startSignalPoll(
    store,
    "r1",
    {
      onSteer: async () => {},
      onAbort: async () => {
        attempts++;
        if (attempts === 1) throw new Error("transient interrupt failure");
      },
    },
    { intervalMs: 20, onError: () => {} },
  );
  try {
    await store.send("r1", { kind: "abort" });
    await until(() => attempts >= 2);
  } finally {
    await stop();
  }
  assert.deepEqual(
    (await takeSignals(store, "r1")).map((s) => s.kind),
    ["abort"],
    "the stop stayed pending through the failed delivery",
  );
});

test("startSignalPoll: doorbell dispatches a signal immediately, far before the poll interval", async () => {
  const store = signalStore();
  const steered: string[] = [];
  const stop = startSignalPoll(
    store,
    "r1",
    {
      onSteer: async (text) => {
        steered.push(text);
      },
      onAbort: async () => {},
    },
    { intervalMs: 60_000 },
  );
  try {
    await store.send("r1", { kind: "steer", text: "now" });
    await until(() => steered.length === 1, 500);
    assert.deepEqual(steered, ["now"]);
  } finally {
    stop();
  }
});

test("startSignalPoll: a steer's ts is dispatched to onSteer (so the agent can persist + dedupe it)", async () => {
  const store = signalStore();
  const seen: Array<{ text: string; ts?: string }> = [];
  const stop = startSignalPoll(
    store,
    "r1",
    {
      onSteer: async (text, ts) => {
        seen.push({ text, ...(ts ? { ts } : {}) });
      },
      onAbort: async () => {},
    },
    { intervalMs: 60_000 },
  );
  try {
    await store.send("r1", { kind: "steer", text: "send it", ts: "900.001" });
    await until(() => seen.length === 1, 500);
    assert.deepEqual(seen, [{ text: "send it", ts: "900.001" }]);
  } finally {
    stop();
  }
});

test("startSignalPoll: a legacy durable followUp row is dispatched as a steer during rolling deploys", async () => {
  const store = signalStore();
  const seen: string[] = [];
  const stop = startSignalPoll(
    store,
    "r1",
    {
      onSteer: async (text) => {
        seen.push(text);
      },
      onAbort: async () => {},
    },
    { intervalMs: 60_000 },
  );
  try {
    await store.send("r1", { kind: "followUp", text: "legacy text" } as never);
    await until(() => seen.length === 1, 500);
    assert.deepEqual(seen, ["legacy text"]);
    assert.equal((await store.chatSignals(testTenant, ["r1"], [])).at(-1)?.kind, "unknown");
  } finally {
    await stop();
  }
});

test("startSignalPoll: a doorbell during a slow drain queues one re-drain (no signal stranded)", async () => {
  const store = signalStore();
  const seen: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => (releaseFirst = r));
  const stop = startSignalPoll(
    store,
    "r1",
    {
      onSteer: async (text) => {
        seen.push(text);
        if (seen.length === 1) await firstGate;
      },
      onAbort: async () => {},
    },
    { intervalMs: 60_000 },
  );
  try {
    await store.send("r1", { kind: "steer", text: "first" });
    await until(() => seen.length === 1);
    await store.send("r1", { kind: "steer", text: "second" });
    releaseFirst();
    await until(() => seen.length === 2);
    assert.deepEqual(seen, ["first", "second"]);
  } finally {
    stop();
  }
});

test("startSignalPoll: stop consumes nothing more — an undrained signal stays pending for the terminal drain", async () => {
  const store = signalStore();
  const seen: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const stop = startSignalPoll(
    store,
    "r1",
    {
      onSteer: async (text) => {
        seen.push(text);
        if (text === "first") await firstGate;
      },
      onAbort: async () => {},
    },
    { intervalMs: 60_000 },
  );
  await store.send("r1", { kind: "steer", text: "first" });
  await until(() => seen.length === 1);
  await store.send("r1", { kind: "steer", text: "second" });
  const stopped = stop();
  releaseFirst();
  await stopped;
  assert.deepEqual(seen, ["first"], "nothing consumed after stop");
  assert.deepEqual(
    (await takeSignals(store, "r1")).map((s) => s.text),
    ["second"],
    "the undrained signal is still pending",
  );
});

test("store: onSignal doorbell fires on send for that run only; unsubscribe stops it", async () => {
  const store = signalStore();
  let rings = 0;
  const off = store.onSignal("r1", () => rings++);
  await until(() => rings >= 1);
  const settled = rings;
  await store.send("other", { kind: "abort" });
  await sleep(300);
  assert.equal(rings, settled, "a signal for another run does not ring this run's doorbell");
  await store.send("r1", { kind: "steer", text: "a" });
  await until(() => rings > settled);
  off();
  const before = rings;
  await store.send("r1", { kind: "steer", text: "b" });
  await sleep(300);
  assert.equal(rings, before, "an unsubscribed doorbell stays silent");
});

test("store: NOTIFY doorbell reaches a listener on a different connection", async () => {
  const url = testDatabaseUrl();
  const sender = createPostgresRunSignalStore(url);
  const receiver = createPostgresRunSignalStore(url);
  const runId = `test-run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    let rings = 0;
    const off = receiver.onSignal(runId, () => rings++);
    await sleep(300);
    await sender.send(runId, { kind: "steer", text: "hello" });
    await until(() => rings >= 1);
    off();
    const taken = await takeSignals(receiver, runId);
    assert.deepEqual(taken, [{ kind: "steer", text: "hello" }], "the durable row is still the truth");
  } finally {
    await sender.close?.();
    await receiver.close?.();
  }
});

test("store: pending retains steers until acknowledged and leaves aborts for terminal drain", async () => {
  const store = signalStore();
  const runId = `test-run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    await store.send(runId, { kind: "steer", text: "a" });
    await store.send(runId, { kind: "abort" });
    await store.send(runId, { kind: "steer", text: "b" });
    assert.deepEqual(
      (await store.pending(runId)).map((s) => s.signal.kind),
      ["steer", "abort", "steer"],
      "a live drain sees everything pending, in order",
    );
    for (const row of await store.pending(runId))
      if (row.signal.kind === "steer") await store.acknowledge(runId, row.id);
    assert.deepEqual(
      (await store.pending(runId)).map((s) => s.signal.kind),
      ["abort"],
      "steers are consumed exactly once; the abort is never consumed by a live drain",
    );
    assert.ok((await store.pendingRuns()).map((run) => run.id).includes(runId));
    assert.deepEqual(
      (await takeSignals(store, runId)).map((s) => s.kind),
      ["abort"],
      "the terminal drain is what consumes the abort",
    );
    assert.deepEqual(await store.pending(runId), []);
    assert.ok(!(await store.pendingRuns()).map((run) => run.id).includes(runId), "nothing outlives the terminal drain");
  } finally {
    await store.close?.();
  }
});

test("store: a signal round-trips ts and request intact", async () => {
  const store = signalStore();
  const runId = `test-run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const request = {
    surface: "slack",
    actor: { externalId: "U1" },
    conversation: { kind: "channel" as const, threadRef: "ch:C1:1.1" },
    text: "why did you do it wrong?",
  };
  try {
    await store.send(runId, { kind: "steer", text: "why did you do it wrong?", ts: "1784151699.674169", request });
    const [taken] = await takeSignals(store, runId);
    assert.equal(taken!.ts, "1784151699.674169", "ts survives the pg round-trip (the inert-#1196 bug)");
    assert.deepEqual(taken!.request, request, "the stored surface request survives for orphan replay");
  } finally {
    await store.close?.();
  }
});

test("store: pendingRunIds lists unconsumed runs; prune deletes only old consumed rows", async () => {
  const store = signalStore();
  const a = `test-run-${Date.now()}-a-${Math.random().toString(36).slice(2)}`;
  const b = `test-run-${Date.now()}-b-${Math.random().toString(36).slice(2)}`;
  try {
    await store.send(a, { kind: "steer", text: "x" });
    await store.send(b, { kind: "steer", text: "y" });
    const pending = (await store.pendingRuns()).map((run) => run.id);
    assert.ok(pending.includes(a) && pending.includes(b));
    await takeSignals(store, a);
    await store.prune(0);
    const after = (await store.pendingRuns()).map((run) => run.id);
    assert.ok(!after.includes(a), "consumed and pruned");
    assert.ok(after.includes(b), "unconsumed survives any prune");
    assert.equal((await takeSignals(store, b)).length, 1, "the surviving signal is intact");
  } finally {
    await store.close?.();
  }
});

test("store: a dedupe key collapses a redelivered steer to one row", async () => {
  const store = signalStore();
  const key = `slack:B:C1:${Date.now()}:steer`;
  try {
    const id = await store.send("r-dedupe", { kind: "steer", text: "go", dedupeKey: key });
    assert.ok(id);
    assert.equal(await store.send("r-dedupe", { kind: "steer", text: "go", dedupeKey: key }), undefined);
    assert.deepEqual(await store.outcome("r-dedupe", { id }), { id, status: "pending" });
    await store.acknowledge("r-dedupe", id, { kind: "replayed", runId: "r-next" });
    assert.deepEqual(await store.outcome("r-dedupe", { dedupeKey: key }), { id, status: "replayed", runId: "r-next" });
    for (const [sig, out, want] of [
      [{ kind: "steer" as const, text: "live" }, undefined, { status: "consumed" }],
      [
        { kind: "steer" as const, text: "no" },
        { kind: "result" as const, result: { status: "refused" as const, reason: "no" } },
        { status: "result", result: { status: "refused", reason: "no" } },
      ],
      [{ kind: "abort" as const }, { kind: "dropped" as const }, { status: "dropped" }],
    ] as const) {
      const sid = (await store.send("r-dedupe", sig))!;
      await store.acknowledge("r-dedupe", sid, out);
      assert.deepEqual(await store.outcome("r-dedupe", { id: sid }), { id: sid, ...want });
    }
    assert.equal((await takeSignals(store, "r-dedupe")).length, 0);
  } finally {
    await store.close?.();
  }
});

test("store: runForDedupeKey names the run a recorded key went to", async () => {
  const store = signalStore();
  const key = `slack:B:C1:${Date.now()}:has`;
  try {
    assert.equal(await store.runForDedupeKey(key), undefined);
    await store.send("r-has", { kind: "steer", text: "go", dedupeKey: key });
    assert.equal(await store.runForDedupeKey(key), "r-has");
  } finally {
    await store.close?.();
  }
});

test("orphan signals survive inspection until explicitly acknowledged", async () => {
  const store = signalStore();
  const runId = `receipt-${crypto.randomUUID()}`;
  await store.send(runId, { kind: "steer", text: "retry me" });
  const [receipt] = await store.pending(runId);
  assert.ok(receipt);
  assert.deepEqual(await store.pending(runId), [receipt]);
  await store.acknowledge("another-run", receipt.id);
  assert.equal((await store.pending(runId)).length, 1);
  await store.acknowledge(runId, receipt.id);
  assert.deepEqual(await store.pending(runId), []);
});
test("startSignalPoll delivers the request and files even when a steer has no caption", async () => {
  const signals = signalStore();
  const request = {
    surface: "web",
    actor: { externalId: "U1" },
    conversation: { kind: "dm" as const, threadRef: "files" },
    text: "",
    attachments: [{ name: "report.txt", mimetype: "text/plain", sizeBytes: 3, blobId: "b1" }],
  };
  let received: unknown;
  const stop = startSignalPoll(signals, "files", {
    onAbort: async () => {},
    onSteer: async (text, ts, carried) => {
      received = { text, ts, request: carried };
    },
  });
  try {
    await signals.send("files", { kind: "steer", request, ts: "1" });
    await until(() => received !== undefined);
    assert.deepEqual(received, { text: "", ts: "1", request });
  } finally {
    await stop();
  }
});

test("failed preparation preserves the entire pending batch for retry", async () => {
  const store = signalStore();
  await store.send("prepare-failure", { kind: "steer", text: "first" });
  await store.send("prepare-failure", { kind: "steer", text: "second" });
  let failed = false;
  const stop = startSignalPoll(
    store,
    "prepare-failure",
    {
      onSteer: async () => {
        throw new Error("upload unavailable");
      },
      onAbort: async () => {},
    },
    {
      intervalMs: 10,
      onError: () => {
        failed = true;
      },
    },
  );
  await until(() => failed);
  await stop();
  assert.deepEqual(
    (await takeSignals(store, "prepare-failure")).map((s) => s.text),
    ["first", "second"],
  );
});

test("a declined late steer stays durable for terminal replay without spinning", async () => {
  const store = signalStore();
  let attempts = 0;
  const stop = startSignalPoll(
    store,
    "late-steer",
    {
      onSteer: async () => {
        attempts++;
        return false;
      },
      onAbort: async () => {},
    },
    { intervalMs: 10 },
  );
  await store.send("late-steer", { kind: "steer", text: "late" });
  await until(() => attempts > 0);
  await sleep(35);
  await stop();
  assert.equal(attempts, 1);
  assert.equal((await takeSignals(store, "late-steer"))[0]?.text, "late");
});

test("failed attachment preparation does not block Stop", async () => {
  const store = signalStore();
  await store.send("stop-after-failure", { kind: "steer", text: "file" });
  await store.send("stop-after-failure", { kind: "abort" });
  let aborted = false;
  const stop = startSignalPoll(
    store,
    "stop-after-failure",
    {
      onSteer: async () => {
        throw new Error("upload unavailable");
      },
      onAbort: async () => {
        aborted = true;
      },
    },
    { intervalMs: 5 },
  );
  try {
    await until(() => aborted);
  } finally {
    await stop();
  }
  assert.equal((await store.pending("stop-after-failure"))[0]?.signal.text, "file");
});

test("waitForClientResult resolves with the matching client_result and consumes it", async () => {
  const store = signalStore();
  await store.send("r1", { kind: "client_result", callId: "other", result: { content: "not mine" } });
  const waiting = waitForClientResult(store, "r1", "call-1", { timeoutMs: 5_000 });
  await sleep(10);
  await store.send("r1", {
    kind: "client_result",
    callId: "call-1",
    result: { content: "3 rows selected", structured: { rows: [1, 2, 3] } },
  });
  assert.deepEqual(await waiting, { content: "3 rows selected", structured: { rows: [1, 2, 3] } });
  assert.deepEqual(
    (await store.pending("r1")).map(({ signal }) => signal.callId),
    ["other"],
    "only the matched answer is acknowledged",
  );
});

test("waitForClientResult finds an answer that landed before it subscribed", async () => {
  const store = signalStore();
  await store.send("r1", { kind: "client_result", callId: "call-1", result: { content: "early", isError: true } });
  assert.deepEqual(await waitForClientResult(store, "r1", "call-1", { timeoutMs: 5_000 }), {
    content: "early",
    isError: true,
  });
  assert.deepEqual(await store.pending("r1"), []);
});

test("waitForClientResult keeps a result whose acknowledge is still in flight when the timeout fires", async () => {
  const store = signalStore();
  let acknowledged = false;
  await store.send("r1", { kind: "client_result", callId: "call-1", result: { content: "just in time" } });
  const loaded = await store.pending("r1");
  const slowAck = {
    ...store,
    pending: async () => loaded,
    acknowledge: async (runId: string, id: string) => {
      await sleep(100);
      await store.acknowledge(runId, id);
      acknowledged = true;
    },
  };
  assert.deepEqual(await waitForClientResult(slowAck, "r1", "call-1", { timeoutMs: 20 }), {
    content: "just in time",
  });
  assert.equal(acknowledged, true, "the waiter resolves only once the answer is acknowledged");
  assert.deepEqual(await store.pending("r1"), []);
});

test("waitForClientResult times out when the page never answers", async () => {
  const store = signalStore();
  const started = Date.now();
  assert.equal(await waitForClientResult(store, "r1", "call-1", { timeoutMs: 50 }), "timeout");
  assert.ok(Date.now() - started >= 45);
});

test("waitForClientResult stops waiting as soon as the turn is cancelled", async () => {
  const store = signalStore();
  const cancel = new AbortController();
  const waiting = waitForClientResult(store, "r1", "call-1", { timeoutMs: 60_000, signal: cancel.signal });
  cancel.abort();
  assert.equal(await waiting, "cancelled");
  const already = new AbortController();
  already.abort();
  assert.equal(
    await waitForClientResult(store, "r1", "call-1", { timeoutMs: 60_000, signal: already.signal }),
    "cancelled",
  );
});

test("a client_result dedupe key lets each call be answered at most once", async () => {
  const store = signalStore();
  const answer = (content: string) =>
    store.send("r1", { kind: "client_result", callId: "c1", result: { content }, dedupeKey: "client:r1:c1" });
  assert.ok(await answer("first"));
  assert.equal(await answer("second"), undefined);
  assert.deepEqual(await waitForClientResult(store, "r1", "c1", { timeoutMs: 1_000 }), { content: "first" });
});

test("startSignalPoll leaves client_result signals pending for the waiting tool", async () => {
  const store = signalStore();
  const steers: string[] = [];
  const stop = startSignalPoll(
    store,
    "r1",
    {
      onSteer: async (text) => {
        steers.push(text);
      },
      onAbort: async () => {},
    },
    { intervalMs: 60_000 },
  );
  await store.send("r1", { kind: "client_result", callId: "c1", result: { content: "done" } });
  await store.send("r1", { kind: "steer", text: "next" });
  await until(() => steers.length === 1);
  await stop();
  assert.deepEqual(
    (await store.pending("r1")).map(({ signal }) => signal.kind),
    ["client_result"],
    "the poll acknowledged the steer but not the client result",
  );
});

test("store: a client_result round-trips, dedupes, and wakes a waiter", async () => {
  const store = signalStore();
  const runId = `test-run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const result = { content: "ok", structured: { ids: ["a"] }, isError: true };
  try {
    const waiting = waitForClientResult(store, runId, "c1", { timeoutMs: 5_000 });
    await sleep(200);
    const send = () =>
      store.send(runId, { kind: "client_result", callId: "c1", result, dedupeKey: `client:${runId}:c1` });
    assert.ok(await send());
    assert.equal(await send(), undefined, "the second answer to the same call is dropped");
    assert.deepEqual(await waiting, result);
    assert.deepEqual(await store.pending(runId), [], "the waiter acknowledged the answer");
  } finally {
    await store.close?.();
  }
});

test("a queued steer remains durable until its native intake acknowledges it", async () => {
  const store = signalStore();
  let acknowledge: (() => Promise<void>) | undefined;
  let deliveries = 0;
  const stop = startSignalPoll(
    store,
    "intake",
    {
      onSteer: async (_text, _ts, _request, ack) => {
        deliveries++;
        acknowledge = ack;
        return false;
      },
      onAbort: async () => {},
    },
    { intervalMs: 5 },
  );
  await store.send("intake", { kind: "steer", text: "queued, not consumed" });
  await until(() => !!acknowledge);
  await sleep(20);
  assert.equal(deliveries, 1);
  assert.equal((await store.pending("intake")).length, 1);
  await acknowledge!();
  await acknowledge!();
  await stop();
  assert.deepEqual(await store.pending("intake"), []);
});
