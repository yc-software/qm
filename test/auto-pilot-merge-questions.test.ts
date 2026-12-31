import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { chatBefore, unverifiedSender } from "../src/auto-pilot/merge-chat.ts";
import { buildApp, signedConfig } from "./support/orchestrator-app.ts";
import { migrateDatabase } from "../src/persistence/pg-pool.ts";
import { testDatabaseUrl, testPgPool } from "./support/test-database.ts";
import { testTenant } from "./support/test-tenant.ts";
import { scopeId } from "../src/types.ts";

async function mergeSession() {
  const built = buildApp(signedConfig());
  const threadRef = randomUUID();
  const scope = scopeId("personal", "U1");
  const { id: sessionId } = await built.sessions.getOrCreateByThread(threadRef, "dm", scope, undefined, "web");
  return { built, sessionId, threadRef };
}

test("0080-merge-question-host names GitHub on pull request records saved before the host was kept", async () => {
  const { built, threadRef } = await mergeSession();
  const pull = { owner: "o", repo: "r", number: 1, sha: "a".repeat(40), from: "b".repeat(40) };
  const q = { ...pull, key: `chat-pr-question:${threadRef}`, threadRef, actorId: "U1", host: "github.com" as const };
  assert.ok(await built.mergeQuestions!.record(testTenant, q));
  const db = testPgPool().forTenant(testTenant);
  await db.q("UPDATE idempotency SET json = json - 'host' WHERE id = $1", [q.key]);
  await testPgPool().q("DELETE FROM qm_schema_migrations WHERE id = 'migrations/0080-merge-question-host'");
  await migrateDatabase(testDatabaseUrl());
  const found = await built.mergeQuestions!.matches(testTenant, q, Date.now());
  assert.partialDeepStrictEqual(found, { host: "github.com", number: 1 });
});

test("a submission claim checks the transcript, queue, lease and question in the same statement", async () => {
  const { built, sessionId, threadRef } = await mergeSession();
  const { runs, signals, sessions, mergeQuestions: questions } = built;
  assert.ok(questions);
  const actor = { id: "U1", type: "internal" as const };
  const q = {
    key: `chat-pr-question:${randomUUID()}`,
    actorId: actor.id,
    threadRef,
    host: "github.com" as const,
    owner: "example",
    repo: "app",
    number: 1,
    from: "b".repeat(40),
    sha: "a".repeat(40),
  };
  for (const other of [{ actorId: "U2" }, { threadRef: "t2" }, { disclosure: "changed" }, null]) {
    const first = { ...q, key: `chat-pr-question:${randomUUID()}` };
    assert.ok(await questions.record(testTenant, first, true));
    assert.equal(await questions.record(testTenant, { ...first, number: 2, ...other }, !!other), false);
    assert.equal(typeof (await questions.matches(testTenant, first, Date.now())), "string");
  }
  const one = { ...q, key: `chat-pr-question:${randomUUID()}` };
  const two = { ...one, number: 2 };
  const reserve = (candidate: typeof one) => questions.record(testTenant, candidate, true);
  assert.deepEqual((await Promise.all([reserve(one), reserve(two)])).sort(), [false, true]);
  assert.ok(await questions.record(testTenant, q));
  const branch = `chat-pr-opening:${randomUUID()}`;
  const [sent, refused] = [await questions.open(testTenant, branch), await questions.open(testTenant, branch)];
  await questions.forget(testTenant, branch, refused);
  assert.equal(await questions.unlinked(testTenant, branch), true, "an opening with no known PR stays on record");
  const opened = { ...q, key: `chat-pr-opened:${randomUUID()}`, replyRunId: "sent" };
  await questions.link(testTenant, branch, sent, opened);
  assert.equal(await questions.unlinked(testTenant, branch), false);
  assert.partialDeepStrictEqual(await questions.matches(testTenant, opened, Date.now()), { replyRunId: "sent" });
  const request = {
    actor,
    origin: { kind: "human" as const },
    conversation: { kind: "dm" as const, threadRef, audience: [actor] },
    text: "<wake>yes</wake>",
    displayText: "yes",
  };
  const silent = async () => {
    const { id } = (await runs.enqueue({ sessionId: threadRef, request: { ...request, displayText: "hold" } })).run;
    await signals.send(id, { kind: "abort", reason: "by user" });
    await runs.complete(id, (await runs.claimById(id, "worker", 60000))!.leaseToken!, { status: "silent" });
    return id;
  };
  const objection = await silent();
  for (let i = 0; i < 205; i++) await silent();
  const { run } = await runs.enqueue({ sessionId: threadRef, request });
  const live = await runs.claimById(run.id, "worker", 60000);
  assert.ok(live?.leaseToken);
  const read = () => signals.chatSignals(testTenant, [run.id], [threadRef], {});
  const unread = (askedAt = 1) => signals.unanswered(testTenant, [run.id], [threadRef], askedAt);
  const before = await read();
  let missed = await unread();
  assert.equal(before.length, 0);
  assert.deepEqual((await unread(Date.now() + 1)).inputs, []);
  assert.deepEqual(
    missed.inputs.map(({ kind, displayText }) => [kind, displayText]),
    Array(206).fill(["earlier", "hold"]),
  );
  const append = (turnId: string, text: string) =>
    sessions.append({ sessionId, turnId }, { kind: "UserMessage", text, body: { speakerId: actor.id } });
  const last = await append(run.id, "yes");
  const recorded = await questions.matches(testTenant, q, run.createdAt);
  assert.ok(recorded && typeof recorded !== "string");
  const claim = (snapshot: typeof before, lease = live, spend = true) =>
    questions.claim(
      testTenant,
      recorded,
      lease,
      run,
      { runIds: [run.id, lease.id], inputs: snapshot, lastUserItem: last, completed: {}, boundary: missed.boundary },
      1,
      { live: true, spend },
    );
  const typed = { envelopeWrapped: true, typedOn: { desktopApp: false as const } };
  await signals.send(run.id, { kind: "steer", ts: "repeat", request: { ...run.request, ...typed } as never });
  assert.partialDeepStrictEqual((await read()).at(-1), { displayText: "yes", ...typed });
  assert.equal(await claim(before), "changed");
  const fresh = await read();
  await signals.send(objection, { kind: "steer", ts: "late", request: { ...run.request, ...typed } as never });
  assert.equal(await claim(fresh), "changed");
  missed = await unread();
  assert.partialDeepStrictEqual(missed.inputs[0], { runId: objection, kind: "steer", ts: "late" });
  for (const runId of [undefined, run.id]) {
    const ts = `moved to ${runId}`;
    await signals.send(objection, { kind: "steer", ts, request: { ...run.request, ...typed } as never });
    const { id } = (await signals.pending(objection)).at(-1)!;
    await signals.acknowledge(objection, id, { kind: "replayed", ...(runId ? { runId } : {}) });
    assert.equal((await unread()).inputs.filter((input) => input.ts === ts).length, runId ? 0 : 1);
  }
  missed = await unread();
  assert.equal(await claim(fresh, { ...live, leaseToken: "superseded" }), "expired");
  assert.equal(await claim(fresh, { ...live, leaseToken: "superseded" }, false), "expired");
  assert.deepEqual((await Promise.all([claim(fresh), claim(fresh)])).sort(), ["claimed", "used"]);
  await append(randomUUID(), "wait");
  assert.equal(await claim(fresh), "changed");
  await questions.record(testTenant, { ...q, number: 2 });
  assert.equal(await claim(fresh), "expired");
  await runs.noteTurnUserSeq(run.id, last.seq);
  await runs.complete(run.id, live.leaseToken, { status: "ok", reply: "done" });
  const completed = (seq: number) => signals.chatSignals(testTenant, [], [threadRef], { [run.id]: seq });
  assert.partialDeepStrictEqual((await completed(last.seq)).at(-1), { kind: "done", displayText: "yes" });
  assert.deepEqual(await completed(last.seq + 1), []);
  await silent();
  assert.deepEqual(
    (await unread(Date.now() + 1)).inputs.map(({ kind }) => kind),
    ["abort", "unrecorded"],
  );
  const { run: quiet } = await runs.enqueue({ sessionId: threadRef, request });
  const working = await runs.claimById(quiet.id, "worker", 60000);
  const press = () => built.app.signalRun(testTenant, quiet.id, { kind: "abort", tree: true }, undefined);
  const { run: waiting } = await runs.enqueue({ sessionId: threadRef, request });
  await press();
  assert.equal(await runs.get(waiting.id), null, "a Stop on the earlier turn removes a waiting yes");
  const { run: yes } = await runs.enqueue({ sessionId: threadRef, request });
  await runs.complete(quiet.id, working!.leaseToken!, { status: "silent" });
  assert.ok(await runs.claimById(yes.id, "worker", 60000));
  await press();
  const stops = await signals.chatSignals(testTenant, [yes.id, yes.id], [threadRef, threadRef], {});
  assert.ok(
    stops.some(({ kind }) => kind === "stop"),
    "and one after it reaches the yes",
  );
});

test("a withdrawn approval counts however the repository name is capitalized", async () => {
  const { mergeQuestions: questions } = buildApp(signedConfig());
  const pull = { host: "github.com" as const, owner: "Acme", repo: "App", number: 1 };
  const reply = randomUUID();
  await questions!.withdraw(testTenant, reply, { ...pull, owner: "acme", repo: "app" }, { reason: "asked to hold" });
  assert.equal(await questions!.spent(testTenant, reply, pull), "asked to hold");
});

test("a message with no verified sender blocks a merge however it arrived, in one lookup", async (t) => {
  const { built, sessionId, threadRef } = await mergeSession();
  const { runs, signals, sessions } = built;
  const queries = t.mock.method(pg.Client.prototype, "query");
  const actor = { id: "U2", type: "internal" as const, externalId: "U2" };
  const conversation = { kind: "channel" as const, threadRef, audience: [] };
  const person = { origin: { kind: "human" as const } };
  const session = { origin: { kind: "automation" as const }, sessionSenderId: "worker" };
  const batch = { origin: { kind: "automation" as const, mixedAmbientBatch: true as const } };
  const check = async (sent: (typeof person | typeof session | typeof batch)[], steered = sent) => {
    const turn = async (source: (typeof sent)[number]) =>
      (await runs.enqueue({ sessionId: threadRef, request: { actor, conversation, text: "hi", ...source } })).run.id;
    const question = await turn(person);
    await sessions.appendMany({ sessionId, turnId: question }, [
      { kind: "UserMessage", text: "status?", body: {} },
      { kind: "ToolCall", callId: question, body: { action: "post", text: "Merge it?" } },
      { kind: "ToolResult", callId: question, body: { ok: true } },
    ]);
    for (const [i, source] of steered.entries()) {
      const request = { surface: "slack", actor, conversation, text: "wait", ...source };
      await signals.send(question, { kind: "steer", text: "wait", ts: `${i}`, request });
      await sessions.append(
        { sessionId, turnId: question },
        { kind: "SteeringMessage", text: "wait", body: { ts: `${i}` } },
      );
    }
    for (const source of sent)
      await sessions.append({ sessionId, turnId: await turn(source) }, { kind: "UserMessage", text: "hi", body: {} });
    const id = await turn(person);
    const said = { kind: "UserMessage" as const, text: "yes", body: { speakerId: "U1" } };
    const reply = await sessions.append({ sessionId, turnId: id }, said);
    const chat = await chatBefore(sessions, { id, sessionId: threadRef, turnUserSeq: reply.seq });
    assert.equal(chat.unnamed?.length, sent.length + steered.length);
    queries.mock.resetCalls();
    const blocked = await unverifiedSender(testTenant, signals, chat.unnamed);
    const reads = queries.mock.calls.filter(({ arguments: [q] }) => JSON.stringify(q).includes("WITH active"));
    return [blocked, reads.length];
  };
  assert.deepEqual(await check([session]), [false, 1]);
  assert.deepEqual(await check(Array(30).fill(session)), [false, 1]);
  assert.deepEqual(await check([session, person], [session]), [true, 1]);
  assert.deepEqual(await check([session, batch], [session]), [true, 1]);
  assert.deepEqual(await check([session], [session, person]), [true, 1]);
});

test("reassess a shared instruction once per age and ask when the PR set changes", async () => {
  const { built, threadRef } = await mergeSession();
  const actor = { id: "U1", type: "internal" as const };
  const text = "merge these";
  const { run } = await built.runs.enqueue({
    sessionId: threadRef,
    request: { actor, origin: { kind: "human" }, conversation: { kind: "dm", threadRef, audience: [actor] }, text },
  });
  let calls = 0;
  const check = async (age: number, requests?: string[], exactRevision = false, chat = "list") =>
    built.mergeQuestions!.scope(testTenant, run, "prior", null, chat, text, age, async () => {
      calls++;
      return requests ? { consent: true, requests, exactRevision } : { reason: "unavailable" };
    });
  const original = ["example/app#1", "example/app#2"];
  assert.equal((await check(0, original)).consent, true);
  assert.equal((await check(25)).reason, "unavailable");
  assert.equal((await check(25, ["EXAMPLE/app#2", original[0]!])).consent, true);
  assert.equal((await check(25, original)).consent, true);
  assert.equal((await check(26, [...original, "example/app#3"])).consent, "ask");
  assert.equal((await check(26, original)).consent, "ask");
  assert.equal(calls, 4);

  const pinned = ["example/app#1"];
  await check(0, pinned, true, "single");
  assert.equal((await check(25, pinned, false, "single")).consent, "ask");
});

test("a split merge question keeps the scope stated before a long tool run", async () => {
  const {
    built: { sessions },
    sessionId,
    threadRef: thread,
  } = await mergeSession();
  const turnId = randomUUID(),
    id = randomUUID(),
    body = { speakerId: "U1" };
  await sessions.appendMany({ sessionId, turnId }, [
    { kind: "UserMessage", text: "status?", body: {} },
    { kind: "ToolCall", callId: "scope", body: { action: "post", text: "Only this revision." } },
    { kind: "ToolResult", callId: "scope", body: { ok: true } },
    { kind: "SteeringMessage", text: "Understood.", body },
    ...Array.from({ length: 105 }, (_, i) => ({ kind: "ToolCall" as const, callId: String(i), body: {} })),
    { kind: "UserMessage", text: "A tool was approved.", hidden: true, body: {} },
    { kind: "ToolCall", callId: "question", body: { action: "post", text: "Merge it?" } },
    { kind: "ToolResult", callId: "question", body: { ok: true } },
    { kind: "SteeringMessage", text: "Merge it", body: { speakerId: "U2" } },
  ]);
  const reply = await sessions.append({ sessionId, turnId: id }, { kind: "UserMessage", text: "yes", body });
  const chat = await chatBefore(sessions, { id, sessionId: thread, turnUserSeq: reply.seq });
  assert.equal(chat?.text, "QM: Only this revision.\n\nPerson: Understood.\n\nQM: Merge it?");
  assert.partialDeepStrictEqual(chat.everyone.at(-1), { from: "someone else", text: "Merge it" });
  assert.equal(chat.posts.length, 1);
});
