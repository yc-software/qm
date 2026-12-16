import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createPostgresRunStore } from "../src/runs/postgres-run-store.ts";
import { type RunSignal } from "../src/runs/run-signal-store.ts";
import { createPostgresRunSignalStore } from "../src/runs/postgres-run-signal-store.ts";
import type { OrchestratorInput } from "../src/core/orchestrator.ts";
import { testDatabaseUrl, testPgPool } from "./support/test-database.ts";
import { testTenant } from "./support/test-tenant.ts";
import { takeSignals } from "./support/build-app.ts";
import { sleep } from "../src/util/async.ts";

test("queued steering transfers files once or leaves the original queue intact", async () => {
  const url = testDatabaseUrl();
  const runtime = createPostgresRunStore(url);
  const signals = createPostgresRunSignalStore(url);
  const runs = runtime.runs;
  const sessionId = randomUUID();
  const actor = { id: "queued-owner", type: "internal" as const };
  const request: OrchestratorInput = {
    actor,
    conversation: { kind: "dm", threadRef: sessionId, audience: [actor] },
    origin: { kind: "direct" },
    text: "",
  };
  const attachments = [{ name: "file.txt", blobId: "queued-blob", sizeBytes: 3, mimetype: "text/plain" }];
  try {
    const { run: target } = await runs.enqueue({ sessionId, request: { ...request, text: "working" } });
    const { run: queued } = await runs.enqueue({ sessionId, request: { ...request, attachments } });
    const signal: RunSignal = {
      kind: "steer",
      text: "",
      dedupeKey: randomUUID(),
      request: {
        surface: "web",
        actor: { externalId: actor.id },
        conversation: { kind: "dm", threadRef: sessionId },
        text: "",
        attachments,
      },
    };
    await testPgPool()
      .forTenant(testTenant)
      .q("UPDATE runs SET created_at=$3 WHERE tenant_id=$1 AND id=$2", [
        testTenant.id,
        queued.id,
        queued.createdAt - 1000,
      ]);
    const { run: later } = await runs.enqueue({ sessionId, request: { ...request, text: "wait" } });
    const snapshot = () => signals.chatSignals(testTenant, [target.id], [sessionId]);
    const chat = async () => (await snapshot()).map(({ kind, text }) => [kind, text]);
    const sequence = (await snapshot())[0]!.queuedSeq;
    assert.ok(sequence);
    assert.deepEqual(await chat(), [
      ["pending", ""],
      ["pending", "wait"],
    ]);
    signal.request!.origin = { kind: "human" };
    const moved = await Promise.all([
      runs.steerQueued(testTenant, queued.id, target.id, signal, signals),
      runs.steerQueued(testTenant, queued.id, target.id, signal, signals),
    ]);
    assert.equal(moved.filter(Boolean).length, 1);
    const promoted = (await snapshot())[0]!;
    assert.equal(promoted.queuedSeq, sequence);
    assert.deepEqual(promoted.origin, queued.request.origin);
    assert.deepEqual(await chat(), [
      ["steer", ""],
      ["pending", "wait"],
    ]);
    for (const source of [{ sessionSenderId: "worker" }, { delegatingRunId: target.id }, { botActor: true }]) {
      const { run } = await runs.enqueue({ sessionId, request: { ...request, origin: { kind: "human" }, ...source } });
      const attempt = { ...signal, dedupeKey: randomUUID() };
      assert.equal(await runs.steerQueued(testTenant, run.id, target.id, attempt, signals), undefined);
      assert.equal((await runs.get(run.id))?.status, "pending");
      await runs.withdraw(run.id);
    }
    const { run: yes } = await runs.enqueue({ sessionId, request: { ...request, text: "yes" } });
    await signals.send(yes.id, { kind: "steer", text: "wait" });
    assert.equal(
      await runs.steerQueued(
        testTenant,
        yes.id,
        target.id,
        { kind: "steer", text: "yes", dedupeKey: randomUUID(), request: { ...signal.request!, text: "yes" } },
        signals,
      ),
      undefined,
    );
    assert.equal((await runs.get(yes.id))?.status, "pending");
    assert.equal((await signals.pending(yes.id))[0]?.signal.text, "wait");
    await signals.send(later.id, { kind: "abort" });
    assert.ok((await chat()).some(([kind]) => kind === "abort"));
    await runs.withdraw(later.id);
    assert.equal(await runs.get(queued.id), null);
    const pending = await takeSignals(signals, target.id);
    assert.equal(pending.length, 1);
    assert.deepEqual(pending[0]?.request?.attachments, attachments);
    assert.deepEqual(pending[0]?.request?.origin, promoted.origin);
    const { run: edited } = await runs.enqueue({ sessionId, request: { ...request, attachments } });
    assert.equal(await runs.editPendingText(edited.id, "new caption", ""), true);
    assert.equal(
      await runs.steerQueued(testTenant, edited.id, target.id, { ...signal, dedupeKey: randomUUID() }, signals),
      undefined,
    );
    assert.equal((await runs.get(edited.id))?.request.text, "new caption");
    assert.equal((await signals.pending(target.id)).length, 0);
    await runs.withdraw(edited.id);
    const lease = await runs.claimById(target.id, "test", 10000);
    assert.ok(lease?.leaseToken);
    await runs.complete(target.id, lease.leaseToken, { status: "ok", reply: "done" });
    const { run: late } = await runs.enqueue({ sessionId, request: { ...request, attachments } });
    assert.equal(
      await runs.steerQueued(testTenant, late.id, target.id, { ...signal, dedupeKey: randomUUID() }, signals),
      undefined,
    );
    assert.deepEqual((await runs.get(late.id))?.request.attachments, attachments);
    await runs.withdraw(late.id);
  } finally {
    await signals.close?.();
    await runs.close?.();
  }
});

test("steering a queued run into the running one wakes that session's waiters", async () => {
  const url = testDatabaseUrl();
  const { runs } = createPostgresRunStore(url);
  const signals = createPostgresRunSignalStore(url);
  const sessionId = randomUUID();
  const actor = { id: "queued-owner", type: "internal" as const };
  const request: OrchestratorInput = {
    actor,
    conversation: { kind: "dm", threadRef: sessionId, audience: [actor] },
    origin: { kind: "direct" },
    text: "follow-up",
  };
  const watch = runs.watchSession(sessionId);
  try {
    const { run: target } = await runs.enqueue({ sessionId, request: { ...request, text: "working" } });
    const { run: queued } = await runs.enqueue({ sessionId, request });
    await sleep(300);
    await watch.changed(0);
    const woke = watch.changed(5_000);
    const steeredAt = performance.now();
    const signal: RunSignal = {
      kind: "steer",
      text: "follow-up",
      dedupeKey: randomUUID(),
      request: {
        surface: "web",
        actor: { externalId: actor.id },
        conversation: { kind: "dm", threadRef: sessionId },
        text: "follow-up",
      },
    };
    assert.ok(await runs.steerQueued(testTenant, queued.id, target.id, signal, signals));
    await woke;
    const wokeAfterMs = performance.now() - steeredAt;
    assert.ok(wokeAfterMs < 1_000, `woke ${Math.round(wokeAfterMs)}ms after the queued run was steered`);
  } finally {
    watch.close();
    await signals.close?.();
    await runs.close?.();
  }
});
