import assert from "node:assert/strict";
import type { DeliveryStore } from "../src/delivery/delivery-store.ts";
import { currentTenant, withTenant } from "../src/tenants/context.ts";

export async function exerciseDeliveryStore(store: DeliveryStore): Promise<void> {
  const d = await store.enqueue({
    destination: { type: "slack", target: "C1" },
    text: "hello",
    idempotencyKey: "fire-1",
  });
  assert.equal(d.deliveredAt, null);

  const dup = await store.enqueue({
    destination: { type: "slack", target: "C1" },
    text: "hello again",
    idempotencyKey: "fire-1",
  });
  assert.equal(dup.id, d.id, "same idempotency key returns the original delivery");
  assert.equal(dup.text, "hello");

  const threaded = await store.enqueue({
    destination: { type: "slack", target: "C1" },
    text: "reply",
    idempotencyKey: "fire-threaded",
    provenance: {
      trigger: "conversation",
      surface: "slack",
      fireKey: "k",
      sourceScopeId: "channel:C1",
      sourceThreadRef: "ch:C1:1.0",
    },
  });
  assert.deepEqual(
    (await store.pending("slack", "ch:C1:1.0")).map((p) => p.id),
    [threaded.id],
    "pending can be narrowed to one source thread",
  );
  assert.deepEqual(await store.pending("slack", "ch:C1:2.0"), []);
  await store.ack(threaded.id, 1);

  const other = await store.enqueue({
    destination: { type: "principal", target: "U-alice", onBehalfOf: "U-carol" },
    text: "for alice",
    idempotencyKey: "fire-2",
  });
  await store.recordRecipientThread(other.id, "dm:D-alice", 111);
  const events = await store.listByRecipientThread("dm:D-alice");
  assert.deepEqual(
    events.map((e) => e.id),
    [other.id],
    "recipient-thread delivery events are queryable",
  );
  assert.equal(events[0]!.recipientThreadRef, "dm:D-alice");
  assert.equal(events[0]!.deliveredAt, 111);
  await store.recordRecipientThread(d.id, "dm:D-alice", 222);
  assert.deepEqual(
    (await store.listByRecipientThread("dm:D-alice")).map((e) => e.id),
    [other.id],
    "only principal deliveries become recipient events",
  );
  const opener = await store.enqueue({
    destination: { type: "principal", target: "U-alice" },
    text: "t",
    idempotencyKey: "o",
  });
  await store.ack(opener.id, 333, undefined, "9.5");
  await store.recordRecipientThread(opener.id, "dm:D-alice", 333);
  const thread = (ts: string) =>
    store.listByRecipientThread(`dm:D-alice:${ts}`, { opener: { recipientThreadRef: "dm:D-alice", messageTs: ts } });
  assert.deepEqual(
    (await thread("9.5")).map((e) => e.id),
    [opener.id],
    "a DM thread under a delivered message lists that delivery",
  );
  assert.deepEqual(await thread("9.6"), []);

  const sourced = await store.enqueue({
    destination: { type: "principal", target: "U-alice", onBehalfOf: "U-carol" },
    text: "from source session",
    idempotencyKey: "cron:c1:slot",
    provenance: {
      trigger: "cron",
      surface: "cron",
      fireKey: "cron:c1:slot",
      sourceScopeId: "personal:U-carol",
      sourceThreadRef: "agent:main:cron:c1",
      sourceSessionId: "source-session",
    },
  });
  assert.deepEqual(
    (await store.listBySourceSession("source-session", "agent:main:cron:c1")).map((e) => e.id),
    [sourced.id],
    "source-session delivery events are queryable",
  );
  assert.deepEqual(
    (await store.listBySourceSession("missing", "agent:main:cron:c1")).map((e) => e.id),
    [sourced.id],
    "legacy sourceThreadRef provenance is enough",
  );
  const runKey = "post:run_1:slack:C1:1.0:1";
  const forRun = await store.enqueue({
    destination: { type: "slack", target: "C1:1.0" },
    text: "turn post",
    idempotencyKey: runKey,
    provenance: { ...sourced.provenance!, fireKey: runKey, sourceRunId: "run_1" },
  });
  const byKey = await store.listBySourceSession("source-session", "agent:main:cron:c1", {
    idempotencyKey: { prefix: "post:run_1:", exact: "ack:run_1" },
  });
  assert.deepEqual(
    byKey.map((e) => e.id),
    [forRun.id],
  );
  await store.ack(forRun.id, 334);
  await store.ack(sourced.id, 333);

  const slackPending = await store.pending("slack");
  assert.deepEqual(
    slackPending.map((p) => p.id),
    [d.id],
    "pending filters by destination type",
  );
  assert.deepEqual(
    (await store.pending("principal")).map((p) => p.id),
    [],
  );

  assert.equal((await store.get(d.id))?.text, "hello");
  assert.equal(await store.get("nope"), null);

  await store.ack(d.id, 123, 88);
  assert.equal((await store.pending("slack")).length, 0, "acked deliveries leave the pending queue");
  const acked = await store.get(d.id);
  assert.equal(acked?.deliveredAt, 123);
  assert.equal(acked?.deliverLatencyMs, Math.max(0, 123 - acked!.createdAt), "deliver latency is delivered − created");
  assert.equal(acked?.slackApiMs, 88, "slack api round-trip recorded from the ack");

  await store.ack(d.id, 456);
  assert.equal((await store.get(d.id))?.deliveredAt, 123, "a second ack does not overwrite the first");

  const recovery = await store.enqueue({
    destination: { type: "slack", target: "C2:171.001", editRef: "171.002" },
    text: "recovered turn reply",
    attachments: [{ name: "report.csv", mimetype: "text/csv", sizeBytes: 42, blobId: "blob-1" }],
    idempotencyKey: "run:r-1",
  });
  assert.equal(recovery.destination.editRef, "171.002", "destination carries editRef through");
  assert.deepEqual(
    (await store.get(recovery.id))?.attachments,
    [{ name: "report.csv", mimetype: "text/csv", sizeBytes: 42, blobId: "blob-1" }],
    "attachments round-trip",
  );
  assert.equal(d.attachments, undefined, "attachment-less deliveries stay bare");
  await store.ackByKey("run:r-1", 200);
  assert.equal((await store.get(recovery.id))?.deliveredAt, 200);
  await store.ackByKey("run:r-1", 300);
  assert.equal((await store.get(recovery.id))?.deliveredAt, 200, "a second ackByKey does not overwrite the first");

  await store.ackByKey("run:r-2", 400);
  const suppressed = await store.enqueue({
    destination: { type: "slack", target: "C3" },
    text: "already delivered live",
    idempotencyKey: "run:r-2",
  });
  assert.notEqual(suppressed.deliveredAt, null, "live-acked recovery copy lands pre-acked");
  assert.equal((await store.pending("slack")).length, 0, "nothing new joins the pending queue");

  const late = await store.enqueue({
    destination: { type: "slack", target: "C4" },
    text: "checkpoint raced the enqueue",
    idempotencyKey: "run:r-3",
  });
  await store.setEditRefByKey("run:r-3", "171.003");
  assert.equal((await store.get(late.id))?.destination.editRef, "171.003", "late checkpoint patches the pending copy");
  assert.equal((await store.get(late.id))?.destination.target, "C4", "rest of the destination is untouched");
  await store.ack(late.id, 500);
  await store.setEditRefByKey("run:r-3", "999.999");
  assert.equal((await store.get(late.id))?.destination.editRef, "171.003", "delivered copies are not patched");

  const shadow = await store.enqueue({
    destination: { type: "principal", target: "U-shadow", onBehalfOf: "U-shadow" },
    text: "what the wake would have said",
    idempotencyKey: "cron:hb-1:1",
    provenance: {
      trigger: "cron",
      surface: "cron",
      fireKey: "cron:hb-1:1",
      sourceScopeId: "personal:U-shadow",
      sourceThreadRef: "agent:main:cron:hb-1",
    },
    shadow: true,
  });
  assert.equal(shadow.shadow, true, "the enqueued row carries the shadow flag");
  assert.equal((await store.pending("principal")).length, 0, "shadow rows never enter the drain queue");
  const shadowList = await store.listShadow();
  assert.deepEqual(
    shadowList.map((d) => d.id),
    [shadow.id],
    "listShadow surfaces the shadow row",
  );
  assert.equal(shadowList[0]!.text, "what the wake would have said");
  assert.equal(shadowList[0]!.provenance?.trigger, "cron", "shadow rows keep full provenance for admin");
  assert.equal((await store.get(shadow.id))?.shadow, true, "shadow flag round-trips through get()");

  await store.enqueue({
    destination: { type: "principal", target: "U-alice", onBehalfOf: "U-carol" },
    text: "another run on the same thread",
    idempotencyKey: "cron:c1:slot2",
    provenance: {
      trigger: "cron",
      surface: "cron",
      fireKey: "cron:c1:slot2",
      sourceScopeId: "personal:U-carol",
      sourceThreadRef: "agent:main:cron:c1",
      sourceSessionId: "off-page-session",
    },
  });
  await store.enqueue({
    destination: { type: "principal", target: "U-alice", onBehalfOf: "U-carol" },
    text: "legacy provenance without a session id",
    idempotencyKey: "cron:legacy:slot",
    provenance: {
      trigger: "cron",
      surface: "cron",
      fireKey: "cron:legacy:slot",
      sourceScopeId: "personal:U-carol",
      sourceThreadRef: "agent:main:cron:legacy",
    },
  });

  const contested = await store.enqueue({
    destination: { type: "group", target: "C-race" },
    text: "enqueued during the deploy overlap",
    idempotencyKey: "fire-race",
  });
  assert.deepEqual(
    (await store.claimPending("group", 60_000)).map((d) => d.id),
    [contested.id],
    "the first drainer claims the row",
  );
  assert.deepEqual(
    (await store.claimPending("group", 60_000)).map((d) => d.id),
    [],
    "a second drainer can't claim it again",
  );
  assert.deepEqual(
    (await store.pending("group")).map((d) => d.id),
    [contested.id],
    "pending() stays claim-agnostic",
  );
  await store.ack(contested.id, 600);
  assert.deepEqual(await store.claimPending("group", 60_000), [], "an acked row never re-surfaces");

  const abandoned = await store.enqueue({
    destination: { type: "group", target: "C-race" },
    text: "claimed, then the drainer died mid-post",
    idempotencyKey: "fire-race-2",
  });
  assert.equal((await store.claimPending("group", 50)).length, 1);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(
    (await store.claimPending("group", 60_000)).map((d) => d.id),
    [abandoned.id],
    "an expired claim re-surfaces (at-least-once)",
  );
  await store.ack(abandoned.id, 700);

  assert.deepEqual(
    [...(await store.existingKeys(["fire-1", "run:r-2", "fire-race-2", "never-enqueued"]))].sort(),
    ["fire-1", "fire-race-2", "run:r-2"],
    "existing keys cover enqueued rows and ack tombstones alike",
  );
  assert.deepEqual(await store.existingKeys([]), new Set());
  assert.deepEqual(
    (await store.listByKeys(["fire-1", "run:r-2", "never-enqueued"])).map((d) => d.idempotencyKey).sort(),
    ["fire-1", "run:r-2"],
  );

  assert.deepEqual(await store.enqueueMany([]), []);
  const batched = await store.enqueueMany([
    { destination: { type: "slack", target: "C1" }, text: "b1", idempotencyKey: "batch-1" },
    { destination: { type: "slack", target: "C1" }, text: "b1-dup", idempotencyKey: "batch-1" },
    { destination: { type: "slack", target: "C1" }, text: "existing", idempotencyKey: "fire-1" },
    { destination: { type: "slack", target: "C2" }, text: "b2", idempotencyKey: "batch-2" },
  ]);
  assert.equal(batched.length, 4);
  assert.equal(batched[0]!.id, batched[1]!.id);
  assert.equal(batched[0]!.text, "b1");
  assert.equal(batched[2]!.id, d.id);
  assert.equal(batched[3]!.text, "b2");
}

export async function exerciseDeliveryExpiry(makeStore: (opts: { maxAgeMs: number }) => DeliveryStore): Promise<void> {
  const store = makeStore({ maxAgeMs: 300 });

  const fresh = await store.enqueue({
    destination: { type: "slack", target: "C-live" },
    text: "young enough to post",
    idempotencyKey: "ttl-fresh",
  });
  assert.deepEqual(
    (await store.claimPending("slack", 60_000)).map((d) => d.id),
    [fresh.id],
    "a row younger than the TTL is claimable",
  );
  await store.ack(fresh.id, Date.now());

  const doomed = await store.enqueue({
    destination: { type: "slack", target: "C-deleted" },
    text: "nobody will ever see this",
    idempotencyKey: "ttl-doomed",
  });
  const unpolled = await store.enqueue({
    destination: { type: "webhook", target: "https://gone.example" },
    text: "a type nothing ever drains",
    idempotencyKey: "ttl-unpolled",
  });
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(
    (await store.pending("slack")).map((d) => d.id),
    [doomed.id],
    "pending() is a pure read — inspecting the queue never drops rows",
  );
  assert.equal((await store.get(doomed.id))?.expiredAt, undefined);
  assert.deepEqual(await store.claimPending("slack", 60_000), [], "an overaged row is never handed out");
  assert.deepEqual(await store.pending("slack"), [], "once swept, pending hides it");
  const expired = await store.get(doomed.id);
  assert.equal(expired?.deliveredAt, null, "an expired row was never delivered");
  assert.ok((expired?.expiredAt ?? 0) > 0, "the give-up is recorded durably on the row");
  assert.deepEqual(await store.claimPending("slack", 60_000), [], "expiry is terminal for that copy");
  assert.ok(
    ((await store.get(unpolled.id))?.expiredAt ?? 0) > 0,
    "draining any type expires overaged rows of every type",
  );

  const inFlight = await store.enqueue({
    destination: { type: "group", target: "C-slow" },
    text: "being posted right now",
    idempotencyKey: "ttl-in-flight",
  });
  assert.equal((await store.claimPending("group", 60_000)).length, 1);
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(await store.claimPending("group", 60_000), [], "another drainer can't claim it");
  assert.equal((await store.get(inFlight.id))?.expiredAt, undefined, "a row under a live claim is never expired");
  await store.ack(inFlight.id, Date.now());

  const lateAck = await store.enqueue({
    destination: { type: "slack", target: "C-late" },
    text: "post raced the expiry",
    idempotencyKey: "ttl-late-ack",
  });
  await new Promise((r) => setTimeout(r, 400));
  await store.claimPending("slack", 60_000);
  assert.ok(((await store.get(lateAck.id))?.expiredAt ?? 0) > 0);
  await store.ack(lateAck.id, Date.now());
  const delivered = await store.get(lateAck.id);
  assert.notEqual(delivered?.deliveredAt, null, "a post that actually landed wins over the expiry");
  assert.equal(delivered?.expiredAt, undefined, "the expiry mark is cleared once delivered");
}

export async function exerciseDeliveryExpiryRevive(
  makeStore: (opts: { maxAgeMs: number }) => DeliveryStore,
): Promise<void> {
  const store = makeStore({ maxAgeMs: 300 });

  const notice = await store.enqueue({
    destination: { type: "slack", target: "C-gone" },
    text: "scheduled notice",
    idempotencyKey: "notice:trigger-1",
    provenance: {
      trigger: "cron",
      surface: "cron",
      fireKey: "notice:trigger-1",
      sourceScopeId: "personal:U-owner",
      sourceThreadRef: "agent:main:cron:t1",
      sourceSessionId: "notice-session",
    },
  });
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(await store.claimPending("slack", 60_000), [], "the overaged notice is swept, not handed out");
  assert.ok(((await store.get(notice.id))?.expiredAt ?? 0) > 0);

  const revived = await store.enqueue({
    destination: { type: "slack", target: "C-restored" },
    text: "scheduled notice (retry)",
    idempotencyKey: "notice:trigger-1",
  });
  assert.equal(revived.id, notice.id, "the once-ever key still owns one row");
  assert.equal(revived.deliveredAt, null);
  assert.equal(revived.expiredAt, undefined, "a dropped once-ever notice re-enqueues instead of deadlocking");
  assert.equal(revived.destination.target, "C-restored", "the revived row carries the fresh destination");
  assert.deepEqual(
    (await store.claimPending("slack", 60_000)).map((d) => d.id),
    [revived.id],
    "the revived notice is claimable again",
  );
  await store.ack(revived.id, Date.now());

  const dedup = await store.enqueue({
    destination: { type: "slack", target: "C-x" },
    text: "same key after delivery",
    idempotencyKey: "notice:trigger-1",
  });
  assert.notEqual(dedup.deliveredAt, null, "a delivered key stays a dedup hit — no re-send after success");

  const claimed = await store.enqueue({
    destination: { type: "group", target: "C-claimed" },
    text: "claimed, then aged out",
    idempotencyKey: "revive-after-claim",
  });
  assert.equal((await store.claimPending("group", 50)).length, 1);
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(await store.claimPending("group", 60_000), [], "the lapsed-claim overaged row is swept");
  assert.ok(((await store.get(claimed.id))?.expiredAt ?? 0) > 0);
  const reclaimable = await store.enqueue({
    destination: { type: "group", target: "C-claimed" },
    text: "claimed, then aged out (retry)",
    idempotencyKey: "revive-after-claim",
  });
  assert.equal(reclaimable.expiredAt, undefined);
  assert.deepEqual(
    (await store.claimPending("group", 60_000)).map((d) => d.id),
    [reclaimable.id],
    "a revived row is immediately claimable — no stale claim survives the revive",
  );
  await store.ack(reclaimable.id, Date.now());

  const racers = await Promise.all(
    ["one", "two", "three"].map((text) =>
      store.enqueue({ destination: { type: "slack", target: "C-race" }, text, idempotencyKey: "race-1" }),
    ),
  );
  assert.equal(new Set(racers.map((r) => r.id)).size, 1, "racing enqueues on one key resolve to a single delivery");
  const raced = (await store.pending("slack")).filter((d) => d.idempotencyKey === "race-1");
  assert.equal(raced.length, 1, "exactly one copy joins the queue");
  await store.ack(raced[0]!.id, Date.now());
}

export async function exerciseDeliveryFail(makeStore: (opts: { maxAgeMs: number }) => DeliveryStore): Promise<void> {
  const store = makeStore({ maxAgeMs: 60_000 });
  const card = await store.enqueue({
    destination: { type: "principal", target: "U-bot" },
    text: "Approval needed",
    idempotencyKey: "command-approval:a1:1",
  });
  const failed = await store.fail(card.id, "cannot_dm_bot", Date.now());
  assert.equal(failed?.failedReason, "cannot_dm_bot");
  assert.ok((failed?.expiredAt ?? 0) > 0, "a failed row leaves the live queue");
  assert.equal(await store.fail(card.id, "cannot_dm_bot", Date.now()), null, "failing twice reports nothing new");
  assert.deepEqual(await store.claimPending("principal", 60_000), [], "a failed row is never handed out");
  const again = await store.enqueue({
    destination: { type: "principal", target: "U-bot" },
    text: "Approval needed",
    idempotencyKey: "command-approval:a1:1",
  });
  assert.equal(again.id, card.id);
  assert.equal(again.failedReason, "cannot_dm_bot", "re-enqueuing the same key does not revive a failed row");
  assert.deepEqual(await store.claimPending("principal", 60_000), []);
  for (const k of ["ack", "ackByKey", "recordRecipientThread"] as const) {
    const { id } = await store.enqueue({ destination: { type: "principal", target: "" }, text: "", idempotencyKey: k });
    await store.fail(id, "cannot_dm_bot", 1);
    if (k === "ack") await store.ack(id, 2);
    else await (k === "ackByKey" ? store.ackByKey(k, 2) : store[k](id, "T", 2));
    assert.equal((await store.get(id))?.failedReason, undefined, `${k} leaves the delivered row refused`);
  }
}

export async function exerciseDeliveryPosted(store: DeliveryStore): Promise<void> {
  const post = async (key: string, destination: Record<string, unknown>, ts: string) => {
    const d = await store.enqueue({
      destination: { type: "slack", target: "C7", ...destination },
      text: key,
      idempotencyKey: `posted-${key}`,
    });
    await store.ack(d.id, 1, undefined, ts);
    return d.id;
  };
  const through = async (target: string, ts: string) => {
    const d = await withTenant(currentTenant(), (tenant) => store.posted(tenant, target, ts));
    return d ? [d.text, d.destination.account ?? null] : null;
  };
  await post("own app", { account: { id: "persona:a" } }, "7.1");
  await post("named when it was made", { account: { id: "default", workspace: "T1" } }, "7.2");
  await post("shared bot", { target: "C7:7.0" }, "7.3");
  await post("an edit of the first", { edit: { messageTs: "7.1" }, account: { id: "persona:b" } }, "7.1");
  await post("same ts in another channel", { target: "C8", account: { id: "persona:a" } }, "7.3");

  assert.deepEqual(await through("C7", "7.1"), ["own app", { id: "persona:a" }]);
  assert.deepEqual(await through("C7:9.9", "7.1"), ["own app", { id: "persona:a" }]);
  assert.deepEqual(await through("C7", "7.2"), ["named when it was made", { id: "default", workspace: "T1" }]);
  assert.deepEqual(await through("C7", "7.3"), ["shared bot", null]);
  assert.deepEqual(await through("C8", "7.3"), ["same ts in another channel", { id: "persona:a" }]);
  assert.equal(await through("C9", "7.1"), null);
  assert.equal(await through("C7", "8.0"), null);
}
