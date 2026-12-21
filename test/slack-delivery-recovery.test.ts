import assert from "node:assert/strict";
import { test } from "node:test";
import { createSlackDeliverer } from "../src/slack/deliveries.ts";
import { statusPlaceholderKey } from "../src/slack/lib.ts";

const RECOVERED_AGE_MS = 60_000;

function agent(opts: { thread?: Array<Record<string, unknown>>; errors?: Record<string, string> }) {
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const record =
    (method: string, result: unknown = {}) =>
    async (args: Record<string, unknown>) => {
      calls.push({ method, args });
      const error = opts.errors?.[method];
      if (error) throw Object.assign(new Error(error), { data: { error } });
      return typeof result === "function" ? result(args) : result;
    };
  const client = {
    conversations: {
      replies: record("conversations.replies", () => ({ messages: opts.thread ?? [] })),
      history: record("conversations.history", () => ({ messages: opts.thread ?? [] })),
    },
    reactions: { add: record("reactions.add") },
    pins: { add: record("pins.add"), remove: record("pins.remove") },
    chat: {
      postMessage: record("chat.postMessage", { ts: "900.100" }),
      update: record("chat.update"),
      delete: record("chat.delete"),
    },
  };
  const acknowledgements: string[] = [];
  const released: Array<{ at: string[]; before: string[] }> = [];
  const posted: unknown[][] = [];
  const checkpoints: Array<[string, string]> = [];
  const core = {
    reportRunEditRef: async (runId: string, editRef: string) => {
      checkpoints.push([runId, editRef]);
    },
    ackDelivery: async (id: string) => {
      acknowledgements.push(id);
    },
  };
  const deliverer = createSlackDeliverer({
    core: core as never,
    flow: { inFlightRuns: new Set<string>() } as never,
    threads: { mark: () => {} } as never,
    clientForIdentity: () => client,
    card: (...thread) => ({
      posted: async (...message) => void posted.push([...thread, ...message]),
      release: async (ts) => {
        released.push({ at: [...thread, ts], before: calls.map((call) => call.method) });
        return undefined;
      },
    }),
  });
  return {
    calls,
    acknowledgements,
    released,
    posted,
    checkpoints,
    methods: () => calls.map((c) => c.method),
    deliver: async (row: {
      destination: Record<string, unknown>;
      idempotencyKey?: string;
      text?: string;
      ageMs?: number;
      firstClaim?: boolean;
      run?: string;
    }) => {
      await deliverer.deliver(client, {
        id: "D1",
        firstClaim: row.firstClaim,
        idempotencyKey: row.idempotencyKey ?? "post:k1",
        text: row.text ?? "",
        destination: { type: "slack", target: "C1:100.200", ...row.destination },
        createdAt: Date.now() - (row.ageMs ?? 0),
        ...(row.run ? { provenance: { sourceRunId: row.run } } : {}),
      } as never);
    },
  };
}

test("a recovered run reply adopts the status placeholder it finds by metadata instead of posting beside it", async () => {
  const h = agent({
    thread: [
      { ts: "100.200", text: "the question" },
      {
        ts: "100.300",
        text: "Working on it…",
        metadata: { event_type: "qm_delivery", event_payload: { idempotency_key: statusPlaceholderKey("r1") } },
      },
    ],
  });
  await h.deliver({ destination: {}, idempotencyKey: "run:r1", text: "the answer", ageMs: RECOVERED_AGE_MS });
  assert.deepEqual(h.methods(), ["conversations.replies", "chat.update"]);
  const update = h.calls[1]!.args;
  assert.equal(update.ts, "100.300");
  assert.equal(update.text, "the answer");
  assert.deepEqual(update.metadata, { event_type: "qm_delivery", event_payload: { idempotency_key: "run:r1" } });
  assert.deepEqual(
    h.checkpoints,
    [["r1", "100.300"]],
    "the adopted placeholder is checkpointed before it is finalized",
  );
  assert.deepEqual(h.acknowledgements, ["D1"]);
});

test("a recovered run reply with no placeholder in the thread posts normally after the probe", async () => {
  const h = agent({ thread: [{ ts: "100.200", text: "the question" }] });
  await h.deliver({ destination: {}, idempotencyKey: "run:r1", text: "the answer", ageMs: RECOVERED_AGE_MS });
  assert.deepEqual(h.methods(), ["conversations.replies", "conversations.replies", "chat.postMessage"]);
  assert.equal(h.calls[2]!.args.text, "the answer");
  assert.deepEqual(h.checkpoints, []);
});

test("a recovered empty run reply deletes the orphaned placeholder it finds by metadata", async () => {
  const h = agent({
    thread: [
      {
        ts: "100.300",
        metadata: { event_type: "qm_delivery", event_payload: { idempotency_key: statusPlaceholderKey("r1") } },
      },
    ],
  });
  await h.deliver({ destination: {}, idempotencyKey: "run:r1", text: "", ageMs: RECOVERED_AGE_MS });
  assert.deepEqual(h.methods(), ["conversations.replies", "chat.delete"]);
  assert.equal(h.calls[1]!.args.ts, "100.300");
});

test("queued replies leave progress intact and check for a previous post only on retry", async () => {
  const row = { destination: { outboxOnly: true, editRef: "100.300" }, idempotencyKey: "run:r1", text: "Done" };
  const fresh = agent({});
  await fresh.deliver({ ...row, firstClaim: true });
  assert.deepEqual(fresh.methods(), ["chat.postMessage"]);
  const retry = agent({ thread: [{ ts: "900.100", metadata: fresh.calls[0]!.args.metadata }] });
  await retry.deliver({ ...row, firstClaim: false });
  assert.deepEqual(retry.methods(), ["conversations.replies"]);
  assert.deepEqual(retry.acknowledgements, ["D1"]);
});

test("a recorded editRef skips the placeholder probe", async () => {
  const h = agent({});
  await h.deliver({
    destination: { editRef: "100.300" },
    idempotencyKey: "run:r1",
    text: "the answer",
    ageMs: RECOVERED_AGE_MS,
  });
  assert.deepEqual(h.methods(), ["chat.update"]);
  assert.deepEqual(h.released, [{ at: ["C1", "100.200", "100.300"], before: [] }]);
});

test("a threaded post from a run is offered to the status card", async () => {
  const h = agent({});
  await h.deliver({ destination: {}, idempotencyKey: "cron:k1", text: "On it." });
  assert.deepEqual(h.posted, []);
  await h.deliver({ destination: {}, idempotencyKey: "post:k2", text: "On it.", run: "r1" });
  assert.deepEqual(h.posted, [["C1", "100.200", { text: "On it." }, "900.100", "r1"]]);
});

for (const [label, destination, method, error] of [
  ["reaction", { react: { messageTs: "100.200", emoji: "eyes" } }, "reactions.add", "already_reacted"],
  ["pin", { pin: { messageTs: "100.200" } }, "pins.add", "already_pinned"],
  ["unpin", { pin: { messageTs: "100.200", remove: true } }, "pins.remove", "no_pin"],
  ["unpin", { pin: { messageTs: "100.200", remove: true } }, "pins.remove", "not_pinned"],
  ["delete", { delete: { messageTs: "100.500" } }, "chat.delete", "message_not_found"],
] as const) {
  test(`a recovered ${label} row acts without probing and acks when Slack answers ${error}`, async () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.join(" "));
    };
    try {
      const h = agent({ errors: { [method]: error } });
      await h.deliver({ destination, ageMs: RECOVERED_AGE_MS });
      assert.deepEqual(h.methods(), [method]);
      assert.deepEqual(h.acknowledgements, ["D1"]);
      assert.deepEqual(errors, []);
    } finally {
      console.error = original;
    }
  });
}

test("a delete refused for a reason other than a missing message still acks but is logged", async () => {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.join(" "));
  };
  try {
    const h = agent({ errors: { "chat.delete": "cant_delete_message" } });
    await h.deliver({ destination: { delete: { messageTs: "100.500" } }, ageMs: RECOVERED_AGE_MS });
    assert.deepEqual(h.acknowledgements, ["D1"]);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /cant_delete_message/);
  } finally {
    console.error = original;
  }
});

test("fresh and recovered reaction, pin and delete rows act directly", async () => {
  for (const ageMs of [0, RECOVERED_AGE_MS]) {
    const react = agent({});
    await react.deliver({ destination: { react: { messageTs: "100.200", emoji: "eyes" } }, ageMs });
    assert.deepEqual(react.methods(), ["reactions.add"]);
    assert.deepEqual(react.acknowledgements, ["D1"]);

    const pin = agent({});
    await pin.deliver({ destination: { pin: { messageTs: "100.200" } }, ageMs });
    assert.deepEqual(pin.methods(), ["pins.add"]);

    const remove = agent({});
    await remove.deliver({ destination: { delete: { messageTs: "100.500" } }, ageMs });
    assert.deepEqual(remove.methods(), ["chat.delete"]);
    assert.equal(remove.calls[0]!.args.ts, "100.500");
    assert.deepEqual(remove.acknowledgements, ["D1"]);
  }
});
