import { test } from "node:test";
import assert from "node:assert/strict";
import { createDeliveryStore } from "../src/delivery/delivery-store.ts";
import { withWebTranscriptDeliveries } from "../src/delivery/web-transcript-delivery.ts";
import { holdThread, testRuns } from "./support/live-run.ts";
import { wireRunResultDeliveries } from "../src/delivery/run-result-delivery.ts";
import { createTranscriptSource } from "../src/sessions/transcript-source.ts";
import { reconstructMessagesFromHistory } from "../src/agent/replay.ts";
import { sleep } from "../src/util/async.ts";
import type { DeliveryStore } from "../src/delivery/delivery-store.ts";
import type { SessionStore } from "../src/sessions/session-store.ts";
import type { DeliveryProvenance, Destination, Principal, ScopeId, TurnResult } from "../src/types.ts";
import type { OrchestratorInput } from "../src/core/orchestrator.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { randomUUID } from "node:crypto";
import { createPostgresRunStore } from "../src/runs/postgres-run-store.ts";
import { personalScope } from "../src/types.ts";

const THREAD = "web:alice@example.com:conv-1";
const SCOPE = personalScope("alice@example.com") as ScopeId;

const cronProvenance = (over: Partial<DeliveryProvenance> = {}): DeliveryProvenance => ({
  trigger: "cron",
  surface: "cron",
  fireKey: "agent:main:cron:c1:100",
  sourceScopeId: SCOPE,
  sourceThreadRef: "agent:main:cron:c1",
  sourceSessionId: "cron-session",
  sourceId: "c1",
  ...over,
});

const webDestination = (target = THREAD): Destination => ({ type: "web", target, audienceScopeId: SCOPE });

async function webSession(sessions: SessionStore, threadRef = THREAD) {
  return sessions.getOrCreateByThread(threadRef, "dm", SCOPE, undefined, "web");
}

function wired() {
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const inner = createDeliveryStore();
  const runs = testRuns();
  const deliveries = withWebTranscriptDeliveries(inner, sessions, runs);
  return { sessions, inner, deliveries, runs };
}

function quietErrors(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => lines.push(args.join(" "));
  return { lines, restore: () => (console.error = original) };
}

test("enqueue stays a plain insert; the drain writes the text durably before the delivery is visible", async () => {
  const { sessions, deliveries } = wired();
  const session = await webSession(sessions);

  await deliveries.enqueue({
    destination: webDestination(),
    text: "Reminder: standup in 10 minutes",
    idempotencyKey: "agent:main:cron:c1:100",
    provenance: cronProvenance(),
  });
  assert.equal((await sessions.getItems(session.id)).length, 0, "no transcript side effect at enqueue time");

  const drained = await deliveries.pending("web");
  assert.equal(drained.length, 1, "the delivery is visible once its text is durable");

  const entries = await sessions.getItems(session.id);
  assert.deepEqual(
    entries.map(({ kind, variant, text, turnId, body }) => ({ kind, variant, text, turnId, body })),
    [
      {
        kind: "AgentMessage",
        variant: null,
        text: "Reminder: standup in 10 minutes",
        turnId: drained[0]!.id,
        body: { via: "cron", sourceId: "c1" },
      },
    ],
  );
  const messages = reconstructMessagesFromHistory(entries);
  assert.equal(messages.at(-1)!.role, "user");
  assert.match(JSON.stringify(messages), /<message from=\\"agent\\" via=\\"cron\\">Reminder: standup in 10 minutes/);
  assert.doesNotMatch(JSON.stringify(messages), /toolCall|toolResult/);
});

test("a delivered post records the source's title and the id of the cron or webhook that sent it", async () => {
  const { sessions, deliveries } = wired();
  const session = await webSession(sessions);

  await deliveries.enqueue({
    destination: webDestination(),
    text: "digest",
    idempotencyKey: "agent:main:cron:c1:150",
    provenance: cronProvenance({ fireKey: "agent:main:cron:c1:150", sourceTitle: " Gmail unread digest " }),
  });
  await deliveries.enqueue({
    destination: webDestination(),
    text: "hook fired",
    idempotencyKey: "webhook:w1:1",
    provenance: cronProvenance({
      trigger: "webhook",
      surface: "webhook",
      fireKey: "webhook:w1:1",
      sourceThreadRef: "webhook:w1:1",
      sourceId: "w1",
    }),
  });
  await deliveries.enqueue({
    destination: webDestination(),
    text: "monitor fired",
    idempotencyKey: "monitor:m1:1",
    provenance: cronProvenance({
      trigger: "monitor",
      surface: "monitor",
      fireKey: "monitor:m1:1",
      sourceThreadRef: "monitor:m1",
      sourceId: undefined,
    }),
  });
  await deliveries.pending("web");

  const bodies = (await sessions.getItems(session.id)).map((e) => [e.text, e.body]);
  assert.deepEqual(bodies.sort(), [
    ["digest", { via: "cron", sourceTitle: "Gmail unread digest", sourceId: "c1" }],
    ["hook fired", { via: "webhook", sourceId: "w1" }],
    ["monitor fired", { via: "monitor" }],
  ]);
});

test("the recorded entry renders through the transcript source", async () => {
  const { sessions, deliveries } = wired();
  const session = await webSession(sessions);

  await deliveries.enqueue({
    destination: webDestination(),
    text: "cron reply body",
    idempotencyKey: "agent:main:cron:c1:200",
    provenance: cronProvenance({ fireKey: "agent:main:cron:c1:200" }),
  });
  await deliveries.pending("web");

  const projected = (await createTranscriptSource(sessions).forRender(session.id)).items;
  assert.deepEqual(
    projected.map((e) => e.kind),
    ["AgentMessage"],
  );
  assert.equal(projected[0]!.text, "cron reply body");
});

test("repeated drains and a restarted decorator never duplicate the transcript entry", async () => {
  const { sessions, inner, deliveries, runs } = wired();
  const session = await webSession(sessions);

  await deliveries.enqueue({
    destination: webDestination(),
    text: "fire once",
    idempotencyKey: "agent:main:cron:c1:300",
    provenance: cronProvenance({ fireKey: "agent:main:cron:c1:300" }),
  });
  await deliveries.pending("web");
  await deliveries.pending("web");
  const restarted = withWebTranscriptDeliveries(inner, sessions, runs);
  await restarted.pending("web");

  assert.equal((await sessions.getItems(session.id)).length, 1, "one delivery across drains and restarts");
});

test("a failed transcript write converges on retry: one entry", async () => {
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  let failNextAppend = true;
  const flaky = {
    ...sessions,
    appendDelivery: async (...args: Parameters<SessionStore["appendDelivery"]>) => {
      if (failNextAppend) {
        failNextAppend = false;
        throw new Error("transient append failure");
      }
      return sessions.appendDelivery(...args);
    },
  };
  const inner = createDeliveryStore();
  const deliveries = withWebTranscriptDeliveries(inner, flaky, testRuns());
  const session = await webSession(sessions);

  await deliveries.enqueue({
    destination: webDestination(),
    text: "written exactly once",
    idempotencyKey: "k-flaky",
    provenance: cronProvenance(),
  });
  assert.deepEqual(await deliveries.pending("web"), [], "held back while the write is incomplete");
  const drained = await deliveries.pending("web");
  assert.equal(drained.length, 1, "the retry dedupes on the entry and delivers");

  assert.equal((await sessions.getItems(session.id)).length, 1);
});

test("a live turn holds the delivery back, unacked, until the write lands", async () => {
  const { sessions, deliveries, runs } = wired();
  const session = await webSession(sessions);
  const finishTurn = await holdThread(runs, THREAD);

  await deliveries.enqueue({
    destination: webDestination(),
    text: "delayed but durable",
    idempotencyKey: "k-busy",
    provenance: cronProvenance(),
  });
  assert.deepEqual(await deliveries.pending("web"), [], "not visible (and so never acked) while the turn runs");
  assert.equal((await sessions.getItems(session.id)).length, 0);

  await finishTurn();
  const drained = await deliveries.pending("web");
  assert.equal(drained.length, 1);
  assert.equal((await sessions.getItems(session.id)).length, 1);
});

test("a turn wedged past the giveup window degrades to a loud nudge-only delivery", async () => {
  const { sessions, inner, deliveries, runs } = wired();
  await webSession(sessions);
  const session = await sessions.getByThread(THREAD);
  await holdThread(runs, THREAD);

  const row = await deliveries.enqueue({
    destination: webDestination(),
    text: "stuck behind a wedged turn",
    idempotencyKey: "k-wedged",
    provenance: cronProvenance(),
  });
  row.createdAt = Date.now() - 11 * 60_000;
  const { lines, restore } = quietErrors();
  try {
    const drained = await deliveries.pending("web");
    assert.equal(drained.length, 1, "the row is released rather than parked forever");
  } finally {
    restore();
  }
  assert.ok(lines.some((line) => line.includes("k-wedged")));
  assert.equal((await sessions.getItems(session!.id)).length, 0);
  assert.equal((await inner.pending("web")).length, 1, "still pending for the BFF's own giveup/ack");
});

test("non-web deliveries pass through untouched", async () => {
  const { sessions, deliveries } = wired();
  const session = await webSession(sessions);
  await deliveries.enqueue({
    destination: { type: "slack", target: "C9" },
    text: "slack text",
    idempotencyKey: "k-slack",
    provenance: cronProvenance(),
  });
  assert.equal((await deliveries.pending("slack")).length, 1);
  assert.equal((await sessions.getItems(session.id)).length, 0);
});

test("legacy rows without provenance or a note are delivered as a nudge, never rewritten", async () => {
  const { sessions, deliveries } = wired();
  const session = await webSession(sessions);
  await deliveries.enqueue({
    destination: webDestination(),
    text: "reply the old build already wrote to the transcript",
    idempotencyKey: "run:legacy-1",
  });
  const drained = await deliveries.pending("web");
  assert.equal(drained.length, 1);
  assert.equal((await sessions.getItems(session.id)).length, 0, "cutover rows keep pre-reshape behavior");
});

test("a spine post to the session's own thread is nudged, not settled and not rewritten", async () => {
  const { sessions, inner, deliveries } = wired();
  const session = await webSession(sessions);
  await deliveries.enqueue({
    destination: webDestination(),
    text: "mid-turn post already recorded as a tool call",
    idempotencyKey: `post:${session.id}:x1`,
    provenance: cronProvenance({ trigger: "conversation", sourceThreadRef: THREAD, sourceSessionId: session.id }),
  });
  const drained = await deliveries.pending("web");
  assert.equal(drained.length, 1, "open tabs still get their refetch nudge");
  assert.equal((await sessions.getItems(session.id)).length, 0);
  assert.equal((await inner.pending("web")).length, 1, "not acked at drain — the BFF settles it");
});

test("a web delivery whose target session is missing is delivered as a nudge, loudly", async () => {
  const { sessions, deliveries } = wired();
  await webSession(sessions);
  const { lines, restore } = quietErrors();
  try {
    await deliveries.enqueue({
      destination: webDestination("web:nobody@example.com:gone"),
      text: "orphaned",
      idempotencyKey: "k-orphan",
      provenance: cronProvenance(),
    });
    const drained = await deliveries.pending("web");
    assert.equal(drained.length, 1, "the nudge still flows");
  } finally {
    restore();
  }
  assert.ok(lines.some((line) => line.includes("web:nobody@example.com:gone")));
  assert.equal(await sessions.countSessions(), 1, "no odd session state is invented for the dead target");
});

const actor: Principal = { id: "alice@example.com", type: "internal" };
const webTurn = (threadRef: string): OrchestratorInput => ({
  surface: "web",
  deliveryTarget: threadRef,
  actor,
  conversation: { kind: "dm", threadRef, audience: [actor] },
  origin: { kind: "direct" },
  text: "do the thing",
});

async function terminalRun(
  deliveries: DeliveryStore,
  inner: DeliveryStore,
  result: TurnResult | { fail: string },
  duringTurn?: () => Promise<void>,
): Promise<string> {
  const { runs } = createPostgresRunStore(testDatabaseUrl());
  wireRunResultDeliveries(runs, deliveries);
  const run = (await runs.enqueue({ sessionId: THREAD, request: webTurn(THREAD), maxAttempts: 1 })).run;
  const claimed = (await runs.claim("w1", 5_000))[0] ?? null;
  await duringTurn?.();
  if ("fail" in result) await runs.fail(run.id, claimed?.leaseToken ?? "", result.fail, { retry: true });
  else await runs.complete(run.id, claimed?.leaseToken ?? "", result);
  const deadline = Date.now() + 2_000;
  while ((await inner.pending("web")).length === 0 && Date.now() < deadline) await sleep(5);
  return run.id;
}

test("a parked web run's failure note lands as a turn_failure entry the web transcript renders", async () => {
  const { sessions, inner, deliveries } = wired();
  const session = await webSession(sessions);
  await terminalRun(deliveries, inner, { fail: "lease expired (reaped)" });

  const drained = await deliveries.pending("web");
  assert.equal(drained.length, 1, "the failure note still nudges");
  const entries = await sessions.getItems(session.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.kind, "Error");
  assert.equal(entries[0]!.errorCode, "turn_failure");
  assert.match(entries[0]!.text ?? "", /I couldn't finish that turn: something went wrong on my end/);
  assert.doesNotMatch(entries[0]!.text ?? "", /lease expired/, "the internal park reason never reaches the transcript");
  assert.ok(entries[0]!.turnId, "carries the run id so the surface-agnostic onTerminal recorder stays idempotent");
});

test("an onTerminal-recorded failure entry suppresses the web drain's duplicate for the same run", async () => {
  const { sessions, inner, deliveries } = wired();
  const session = await webSession(sessions);
  const runs = createPostgresRunStore(testDatabaseUrl()).runs;
  wireRunResultDeliveries(runs, inner, undefined, sessions);
  const run = (await runs.enqueue({ sessionId: THREAD, request: webTurn(THREAD), maxAttempts: 1 })).run;
  const claimed = (await runs.claim("w1", 5_000))[0] ?? null;
  await runs.fail(run.id, claimed?.leaseToken ?? "", "lease expired (reaped)", { retry: true });
  const deadline = Date.now() + 2_000;
  while ((await inner.pending("web")).length === 0 && Date.now() < deadline) await sleep(5);

  let drained = await deliveries.pending("web");
  for (let i = 0; i < 100 && drained.length === 0; i++) {
    await sleep(10);
    drained = await deliveries.pending("web");
  }
  assert.equal(drained.length, 1, "the nudge still flows");
  const failures = (await sessions.getItems(session.id)).filter(
    (e) => e.kind === "Error" && e.errorCode === "turn_failure",
  );
  assert.equal(failures.length, 1, "one durable record per failed run across both writers");
});

test("a failure the orchestrator already recorded for this run is not written twice", async () => {
  const { sessions, inner, deliveries } = wired();
  const session = await webSession(sessions);
  await terminalRun(deliveries, inner, { fail: "boom" }, async () => {
    await sessions.append({ sessionId: session.id }, { kind: "Error", errorCode: "turn_failure", text: "boom" });
  });
  await deliveries.pending("web");

  const failures = (await sessions.getItems(session.id)).filter(
    (e) => e.kind === "Error" && e.errorCode === "turn_failure",
  );
  assert.equal(failures.length, 1, "the in-turn record already covers the failure");
});

test("another run's failure record never suppresses this run's note", async () => {
  const { sessions, inner, deliveries } = wired();
  const session = await webSession(sessions);
  const writer = { sessionId: session.id };
  await sessions.append(writer, {
    kind: "Error",
    errorCode: "turn_failure",
    text: "earlier run, delivered note",
    turnId: randomUUID(),
  });
  await sessions.append(writer, {
    kind: "Error",
    errorCode: "turn_failure",
    text: "overlapping run, in-turn record",
    turnId: randomUUID(),
  });
  await terminalRun(deliveries, inner, { fail: "boom" });
  await deliveries.pending("web");

  const failures = (await sessions.getItems(session.id)).filter(
    (e) => e.kind === "Error" && e.errorCode === "turn_failure",
  );
  assert.equal(failures.length, 3, "suppression is keyed to this run's own record");
});

test("a recovered reply already recorded by its own turn is settled without a rewrite or a nudge", async () => {
  const { sessions, inner, deliveries } = wired();
  const session = await webSession(sessions);
  await terminalRun(deliveries, inner, {
    status: "ok",
    sessionId: session.id,
    reply: "already in the transcript",
    sourceAssistantEntrySeq: 6,
  });

  assert.deepEqual(await deliveries.pending("web"), [], "nothing new to fetch, so nothing to nudge");
  assert.equal((await sessions.getItems(session.id)).length, 0);
  assert.deepEqual(await inner.pending("web"), [], "the row is acked, not stuck pending");
});

test("a recovered attachments-only reply is nudged, never silently settled away", async () => {
  const { sessions, inner, deliveries } = wired();
  const session = await webSession(sessions);
  const atts = [{ name: "report.csv", mimetype: "text/csv", sizeBytes: 42, blobId: "blob-1" }];
  await terminalRun(deliveries, inner, {
    status: "ok",
    sessionId: session.id,
    reply: "",
    attachments: atts,
    sourceAssistantEntrySeq: 6,
  });

  const drained = await deliveries.pending("web");
  assert.equal(drained.length, 1, "the attachments ride the nudge instead of being acked away");
  assert.deepEqual(drained[0]!.attachments, atts);
  assert.equal((await sessions.getItems(session.id)).length, 0);
});

test("a recovered reply the turn never recorded is written into the transcript as the agent's delivery", async () => {
  const { sessions, inner, deliveries } = wired();
  const session = await webSession(sessions);
  await terminalRun(deliveries, inner, { status: "ok", sessionId: session.id, reply: "recovered reply" });

  const drained = await deliveries.pending("web");
  assert.equal(drained.length, 1);
  const entries = await sessions.getItems(session.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.kind, "AgentMessage");
  assert.equal(entries[0]!.text, "recovered reply");
  const model = JSON.stringify(reconstructMessagesFromHistory(entries));
  assert.match(model, /recovered reply/);
  assert.doesNotMatch(model, /"via"/, "the turn's own reply carries no delivery badge");
});

test("a delivery marks the web conversation unread for its participant", async () => {
  const { sessions, deliveries } = wired();
  const session = await webSession(sessions);
  await sessions.addParticipant(session.id, "alice@example.com");
  await sessions.updateParticipantView(session.id, "alice@example.com", { readAt: 1 });
  assert.notEqual((await sessions.getForParticipant(session.id, "alice@example.com"))!.unread, true);

  await deliveries.enqueue({
    destination: webDestination(),
    text: "Reminder: standup in 10 minutes",
    idempotencyKey: "agent:main:cron:c1:900",
    provenance: cronProvenance(),
  });
  await deliveries.pending("web");

  assert.equal((await sessions.getForParticipant(session.id, "alice@example.com"))!.unread, true);
});

const sentAsAlice = { ts: "123.789", name: "Alice", speakerId: "alice@example.com" };

test("Slack send receipts survive a restart, retry a busy session, and collapse against the Slack event", async () => {
  const { sessions, inner, deliveries, runs } = wired();
  const session = await webSession(sessions, "dm:D123");
  const finishTurn = await holdThread(runs, "dm:D123");
  const input = {
    destination: {
      ...webDestination("dm:D123"),
      webTranscript: { kind: "slack_reply" as const, sessionId: session.id, ...sentAsAlice },
    },
    text: "Sent as Alice",
    idempotencyKey: "slack-reply:session:D123:123.789",
  };
  await deliveries.enqueue(input);
  assert.equal((await sessions.getItems(session.id)).length, 0);
  assert.equal((await inner.pending("web")).length, 1);
  await finishTurn();
  const restarted = withWebTranscriptDeliveries(inner, sessions, runs);
  assert.equal((await restarted.pending("web")).length, 1);
  await restarted.enqueue(input);
  const entries = (await createTranscriptSource(sessions).forRender(session.id)).items;
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.kind, "UserMessage");
  assert.equal(entries[0]!.text, input.text);
  await sessions.append(
    { sessionId: session.id },
    {
      kind: "UserMessage",
      text: input.text,
      externalId: "123.789",
      body: { name: "Alice" },
    },
  );
  const visible = (await createTranscriptSource(sessions).forRender(session.id)).items;
  assert.equal(visible.length, 1);
  assert.equal(visible[0]!.body.slackReplyReceipt, undefined);
});

test("concurrent Slack receipt writers record one item and preserve distinct equal messages", async () => {
  const { sessions, inner, runs } = wired();
  const session = await webSession(sessions, "dm:D123");
  const writers = Array.from({ length: 4 }, () => withWebTranscriptDeliveries(inner, sessions, runs));
  for (const ts of ["123.100", "123.200"]) {
    await Promise.all(
      writers.map((writer) =>
        writer.enqueue({
          destination: {
            ...webDestination("dm:D123"),
            webTranscript: { kind: "slack_reply", sessionId: session.id, ...sentAsAlice, ts },
          },
          text: "App test!",
          idempotencyKey: `slack-reply:${session.id}:D123:${ts}`,
        }),
      ),
    );
  }
  const items = await sessions.getItems(session.id);
  assert.deepEqual(
    items.map((item) => [item.kind, item.text, item.externalId, item.body.speakerId]),
    [
      ["UserMessage", "App test!", "123.100", "alice@example.com"],
      ["UserMessage", "App test!", "123.200", "alice@example.com"],
    ],
  );
});

test("deferred personal-context cron delivery is refused if another participant joins before transcript commit", async () => {
  const { sessions, inner, deliveries, runs } = wired();
  const session = await webSession(sessions);
  const finishTurn = await holdThread(runs, THREAD);
  const generated = await deliveries.enqueue({
    destination: { ...webDestination(), privateDmOnly: true },
    text: "private summary",
    idempotencyKey: "cron-private-race",
    provenance: cronProvenance({ fireKey: "cron-private-race" }),
  });
  const literal = await deliveries.enqueue({
    destination: webDestination(),
    text: "literal reminder",
    idempotencyKey: "cron-literal-race",
    provenance: cronProvenance({ fireKey: "cron-literal-race", sourceSessionId: undefined }),
  });
  await deliveries.enqueue({
    destination: { ...webDestination("web:alice@example.com:gone"), privateDmOnly: true },
    text: "private summary",
    idempotencyKey: "cron-private-no-session",
  });
  assert.deepEqual(await deliveries.pending("web"), []);
  await sessions.addParticipant(session.id, "bob@example.com");
  await finishTurn();
  generated.createdAt = Date.now() - 11 * 60_000;
  const drained = await deliveries.pending("web");
  assert.deepEqual(
    drained.map((d) => d.id),
    [literal.id],
  );
  assert.deepEqual(
    (await sessions.getItems(session.id)).map((item) => item.text),
    ["literal reminder"],
  );
  assert.match((await inner.get(generated.id))?.failedReason ?? "", /verified DM/);
});
