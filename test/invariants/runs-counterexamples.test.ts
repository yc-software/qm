import "../support/auto-fake-sprites.ts";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../support/build-app.ts";
import { testConfig } from "../support/test-config.ts";
import { createPostgresRunStore } from "../../src/runs/postgres-run-store.ts";
import { processRun } from "../../src/runs/worker.ts";
import type { Orchestrator, OrchestratorInput } from "../../src/core/orchestrator.ts";
import type { Principal, TurnRequest, TurnResult } from "../../src/types.ts";
import type { RunStore } from "../../src/runs/run-store.ts";
import { testDatabaseUrl } from "../support/test-database.ts";

const actor: Principal = { id: "internal:U1", type: "internal" };
const request = (text: string, threadRef: string): OrchestratorInput => ({
  modelAccount: "company",
  actor,
  conversation: { kind: "dm", threadRef, audience: [actor] },
  origin: { kind: "direct" },
  text,
});
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test("RUNS-4: an orphaned steer survives a transient replay failure", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "inv-runs-")) }));
  after(() => built.runtime.stop());
  const threadRef = `t-orphan-blip-${crypto.randomUUID()}`;
  const { run } = await built.runs.enqueue({ sessionId: threadRef, request: request("hi", threadRef) });
  const steer: TurnRequest = {
    surface: "web",
    actor: { externalId: "web-eve" },
    conversation: { kind: "dm", threadRef: `web:web-eve:${crypto.randomUUID()}` },
    origin: { kind: "human" },
    text: "please also do this",
  };
  await built.signals.send(run.id, { kind: "steer", text: "please also do this", ts: "1712.900", request: steer });
  const claimed = await built.runs.claimById(run.id, "test-worker", 5_000);

  const enqueue = built.runs.enqueue;
  built.runs.enqueue = async () => {
    throw new Error("Connection terminated unexpectedly");
  };
  try {
    await built.runs.complete(run.id, claimed!.leaseToken!, { status: "ok", reply: "done" });
    await sleep(300);
    await built.app.replayOrphanedRunSignals(run.id).catch(() => undefined);
  } finally {
    built.runs.enqueue = enqueue;
  }
  await built.app.replayOrphanedRunSignals(run.id);

  let replayed = false;
  for (let i = 0; i < 30 && !replayed; i++) {
    replayed = (await built.runs.list({ limit: 500 })).some(
      (r) => r.id !== run.id && r.request.text === "please also do this",
    );
    if (!replayed) await sleep(100);
  }
  assert.ok(replayed, "the steered message was dropped: no run carries its text after the blip cleared");
});

test("RUNS-5: a session's turns run in enqueue order even when instance clocks disagree", async () => {
  const url = testDatabaseUrl();
  const instanceA = createPostgresRunStore(url);
  const instanceB = createPostgresRunStore(url);
  try {
    const realNow = Date.now;
    Date.now = () => realNow() + 5_000;
    const m1 = (await instanceA.runs.enqueue({ sessionId: "fifo", request: request("first", "fifo") })).run;
    Date.now = realNow;
    const m2 = (await instanceB.runs.enqueue({ sessionId: "fifo", request: request("second", "fifo") })).run;
    assert.ok(m2.createdAt < m1.createdAt, "precondition: B's stamp is earlier although B enqueued later");
    const first = (await instanceB.runs.claim("w", 60_000))[0];
    assert.equal(first?.request.text, "first", "the later message was claimed ahead of the earlier one");
  } finally {
    await Promise.all([instanceA.close(), instanceB.close()]);
  }
});

test("RUNS-6: a worker cut off from the database stops its turn before another worker can run the same run", async () => {
  const url = testDatabaseUrl();
  const store = createPostgresRunStore(url);
  const other = createPostgresRunStore(url);
  const ttl = 300;
  let w1Cancelled = false;
  let finishW1!: () => void;
  const orchestrator: Orchestrator = {
    handleTurn: (input: OrchestratorInput) =>
      new Promise<TurnResult>((resolve) => {
        finishW1 = () => resolve({ status: "ok", sessionId: "s", reply: "late" } as TurnResult);
        input.cancel?.addEventListener("abort", () => {
          w1Cancelled = true;
          resolve({ status: "ok", sessionId: "s", reply: "cancelled" } as TurnResult);
        });
      }),
    async screenSecuritySteer() {
      return "allow";
    },
    async regenerateTitle() {
      return null;
    },
    async suggestNextPrompt() {
      return null;
    },
  } as unknown as Orchestrator;
  const partitioned: RunStore = {
    ...store.runs,
    async heartbeat() {
      throw new Error("connect ETIMEDOUT");
    },
    async complete() {
      throw new Error("connect ETIMEDOUT");
    },
    async fail() {
      throw new Error("connect ETIMEDOUT");
    },
  };
  try {
    await store.runs.enqueue({ sessionId: "zombie", request: request("go", "zombie") });
    const run = (await store.runs.claim("w1", ttl))[0]!;
    const w1 = processRun({ runs: partitioned, orchestrator, leaseTtlMs: ttl, heartbeatIntervalMs: 50 }, run).catch(
      () => undefined,
    );
    await sleep(ttl + 100);
    const reaped = await other.runs.reapExpired();
    assert.equal(reaped.requeued, 1, "precondition: the reaper requeued the lapsed run");
    const w2 = await other.runs.claim("w2", 60_000);
    assert.equal(w2[0]?.id, run.id, "precondition: a second worker now owns the run");
    await sleep(3 * ttl);
    const stillRunning = !w1Cancelled;
    finishW1?.();
    await w1;
    assert.equal(stillRunning, false, "W1's turn is still executing while W2 runs the same run");
  } finally {
    await Promise.all([store.close(), other.close()]);
  }
});
