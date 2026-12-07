import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "./support/build-app.ts";
import type { TurnRequest } from "../src/types.ts";
import { testConfig } from "./support/test-config.ts";
import { firstAttemptFailed } from "./support/settle.ts";
import { nextPostOrdinal, surfaceEnqueues, turnPostKeys } from "../src/core/orchestrator/turn-helpers.ts";
import { type NewItem, storedItem } from "../src/sessions/items.ts";

function freshApp() {
  return buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "ap-dedup-")) }));
}

const actor = { externalId: "U1" };

function channelTurn(text: string, extra: Partial<TurnRequest> = {}): TurnRequest {
  return {
    surface: "slack",
    actor,
    conversation: { kind: "channel", threadRef: "ch:C9:t1", channelRef: "C9", audience: [actor] },
    deliveryTarget: "slack:C9:t1",
    surfaceTools: true,
    addressed: true,
    origin: { kind: "human" },
    text,
    ...extra,
  };
}

test("a retried turn does not re-post: the same position dedups against the delivered row", async (t) => {
  const built = freshApp();
  const req = channelTurn("!post-lost-result deploy is done", { idempotencyKey: "dedup-retry-1" });

  await firstAttemptFailed(built, req);
  const afterFirst = await built.deliveries.pending("slack");
  assert.equal(afterFirst.length, 1, "the interrupted attempt already enqueued its post");

  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(61_000);
  const res = await built.app.turn(req);
  assert.equal(res.status, "silent", res.reason);

  const rows = (await built.deliveries.pending("slack")).filter((d) => d.idempotencyKey.startsWith("post:"));
  assert.equal(rows.length, 1, "the retry's re-post collapses onto the first attempt's delivery");
  assert.equal(rows[0]!.text, "deploy is done", "the delivered copy is the first attempt's, keyed not text-matched");
  assert.match(
    rows[0]!.idempotencyKey,
    /^post:.+:slack:slack:C9:t1:0$/,
    "the key is the turn's run id, the destination, and the position — nothing per-attempt",
  );
});

test("a resumed turn's NEW post after a completed one is delivered, not swallowed by the dedup", async () => {
  const built = freshApp();
  const req = channelTurn("!post-then-boom first update|second update", { idempotencyKey: "dedup-resume-1" });

  const res = await built.app.turn(req);
  assert.equal(res.status, "silent", res.reason);

  const rows = (await built.deliveries.pending("slack")).filter((d) => d.idempotencyKey.startsWith("post:"));
  assert.deepEqual(
    rows.map((d) => d.text).sort(),
    ["first update", "second update"],
    "the completed post is recorded work, so the resume's continuation posts at the next position",
  );
  assert.equal(new Set(rows.map((d) => d.idempotencyKey)).size, 2, "each post holds its own key");
});

test("a retried automation fire (surface 'monitor') still seeds past its recorded post — the NEW post delivers", async () => {
  const built = freshApp();
  const req: TurnRequest = {
    surface: "monitor",
    actor,
    conversation: { kind: "channel", threadRef: "monitor:M1:t1", channelRef: "C9", audience: [actor] },
    surfaceTools: true,
    origin: { kind: "automation", destination: { type: "slack", target: "slack:C9:t1" } },
    text: "!post-then-boom monitor first|monitor second",
    idempotencyKey: "dedup-monitor-1",
  };

  const res = await built.app.turn(req);
  assert.equal(res.status, "silent", res.reason);

  const rows = (await built.deliveries.pending("slack")).filter((d) => d.idempotencyKey.startsWith("post:"));
  assert.deepEqual(
    rows.map((d) => d.text).sort(),
    ["monitor first", "monitor second"],
    "the seed counts entries recorded under the surface tool's real name, not the fire's surface label",
  );
});

test("distinct posts in one turn each get their own key and all deliver", async () => {
  const built = freshApp();
  const res = await built.app.turn(channelTurn("!post2 alpha|beta", { idempotencyKey: "dedup-two-1" }));
  assert.equal(res.status, "silent", res.reason);

  const rows = (await built.deliveries.pending("slack")).filter((d) => d.idempotencyKey.startsWith("post:"));
  assert.deepEqual(rows.map((d) => d.text).sort(), ["alpha", "beta"]);
  assert.equal(new Set(rows.map((d) => d.idempotencyKey)).size, 2);
});

test("completedSurfaceEnqueues counts only completed surface enqueue calls after the interrupted user entry", () => {
  const entry = (seq: number, item: NewItem) => storedItem(item, { sessionId: "s", seq, createdAt: seq });
  const call = (seq: number, tool: string, callId: string, body: Record<string, unknown>) =>
    entry(seq, { kind: "ToolCall", tool, callId, body });
  const result = (seq: number, tool: string, callId: string, body: Record<string, unknown> = {}) =>
    entry(seq, { kind: "ToolResult", tool, callId, body });
  const entries = [
    entry(0, { kind: "UserMessage", text: "!go" }),
    call(1, "slack", "a", { action: "post" }),
    result(2, "slack", "a", { action: "post" }),
    call(3, "execute", "b", { command: "make" }),
    result(4, "execute", "b"),
    call(5, "slack", "c", { action: "reach" }),
    result(6, "slack", "c", { action: "reach" }),
    call(7, "slack", "d", { action: "post" }),
    entry(8, { kind: "ToolResult", tool: "slack", callId: "d", isError: true, body: { interrupted: true } }),
    call(9, "slack", "e", { action: "post" }),
    entry(10, { kind: "ToolResult", tool: "slack", callId: "e", isError: true, body: { message: "boom" } }),
    call(11, "slack", "f", { action: "post" }),
    result(12, "slack", "f", { ok: false, message: "rejected" }),
    call(13, "slack", "g", { action: "post" }),
    result(14, "slack", "g", { ok: false, message: "failed delivery", deliveryId: "del-0" }),
  ];
  assert.deepEqual(surfaceEnqueues(entries, 0, "slack"), { succeeded: 2, interrupted: true });
  assert.equal(surfaceEnqueues(entries, 5, "slack").succeeded, 0, "entries at or before sinceSeq are excluded");
  const d = (id: string, idempotencyKey: string) => ({ id, idempotencyKey });
  const afterRead = surfaceEnqueues(
    [
      entries[0]!,
      call(1, "slack", "a", { action: "post" }),
      entry(2, { kind: "ToolResult", tool: "slack", callId: "a", isError: true, body: { interrupted: true } }),
      call(3, "slack", "b", { action: "read_thread" }),
      result(4, "slack", "b", { ok: true }),
    ],
    0,
    "slack",
  );
  assert.equal(
    nextPostOrdinal([d("d0", "post:r1:slack:C1:t1:0")], "r1", {
      settledIds: new Set(),
      dedupUnsettled: afterRead.interrupted,
    }),
    0,
  );
  assert.equal(nextPostOrdinal([d("d1", "post:r1:slack:C1:t1:1"), d("d0", "post:r1:slack:C1:t1:0:interim")], "r1"), 2);
  assert.equal(
    nextPostOrdinal([d("d1", "post:r1:slack:C1:t1:1")], "r1", { settledIds: new Set(), dedupUnsettled: true }),
    1,
  );

  const noCallIds = [
    entry(0, { kind: "UserMessage", text: "!go" }),
    call(1, "slack", "", { action: "post" }),
    result(2, "post", ""),
    call(3, "slack", "", { action: "post" }),
  ];
  assert.equal(
    surfaceEnqueues(noCallIds, 0, "slack").succeeded,
    1,
    "callId-less results pair with the latest open call",
  );
});

test("turnPostKeys mints deterministic per-destination position keys and seeds past recorded work", () => {
  const keys = turnPostKeys("run-1");
  const dest = { type: "slack", target: "C1:100.1" };
  assert.equal(keys.key(dest, keys.take()), "post:run-1:slack:C1:100.1:0");
  assert.equal(keys.key(dest, keys.take()), "post:run-1:slack:C1:100.1:1");
  const seeded = turnPostKeys("run-1");
  seeded.seed(2);
  assert.equal(seeded.key(dest, seeded.take()), "post:run-1:slack:C1:100.1:2");
});
