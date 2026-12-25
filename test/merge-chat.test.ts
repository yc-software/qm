import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { delegationBatch } from "../src/auto-pilot/broker-chat-run.ts";
import { actor, conversation, rig, scope } from "./support/session-syscalls.ts";
import { chatBefore as readChat } from "../src/auto-pilot/merge-chat.ts";
import { indexChoices } from "../src/auto-pilot/merge-choices.ts";
import { readExchange } from "../src/auto-pilot/merge-context.ts";
import { currentInstruction } from "../src/auto-pilot/merge-instruction.ts";
import { testTenant } from "./support/test-tenant.ts";
import { backwardMessages, deliveryOrder, visibleMessages } from "../src/sessions/session-share.ts";
import { DuplicateCallError } from "../src/sessions/session-store.ts";
import { mergeSession, hiddenMessages } from "./support/merge-session.ts";
import { buildApp, signedConfig } from "./support/orchestrator-app.ts";

const chatBefore = readChat.bind(undefined, testTenant);

test("repeated child returns preserve the original chat reply beyond 32 delegations", async () => {
  const r = await rig();
  const child = await r.sessions.getOrCreateByThread("agent:main:subagent:worker", "dm", scope);
  await r.sessions.setParentSession(child.id, r.room.id);
  const { run: root } = await r.runs.enqueue({
    sessionId: r.room.threadRef,
    request: { actor, conversation, surface: "slack", origin: { kind: "human" }, text: "review" },
  });
  let run = root;
  for (let i = 0; i < 33; i++) {
    const request = { ...root.request, sessionSenderId: child.id, delegatingRunId: run.id };
    run = (await r.runs.enqueue({ sessionId: r.room.threadRef, request })).run;
  }
  await assert.rejects(delegationBatch(testTenant, r, [run.id], Date.now() - 1), /deadline/);
  const stop = new AbortController();
  const batch = await delegationBatch(testTenant, r, [run.id], Date.now() + 60000, stop.signal);
  const returns = batch.chain.filter((entry) => entry.id !== root.id);
  assert.equal(returns.length, 33);
  let checks = 0;
  for (const { request } of returns) {
    const { readOnly } = request;
    Object.defineProperty(request, "readOnly", {
      get() {
        checks++;
        return readOnly;
      },
    });
  }
  for (const entry of returns) assert.equal((await batch.evidence(entry))?.id, root.id);
  assert.ok(checks <= 2 * returns.length, `${checks} read-only checks for ${returns.length} handbacks`);
  assert.equal((await batch.evidence(run, root.id))?.id, root.id);
  stop.abort();
  assert.equal(await batch.evidence(run, root.id), undefined);
});

test("merge evidence cannot be read without its tenant even in a bound session", async () => {
  const { sessions, sessionId, userReply } = await mergeSession();
  await userReply("Hold the release");
  for (const messagesOnly of ["chat", "instructions", "followUps"] as const) {
    await assert.rejects(sessions.getItems(sessionId, { messagesOnly }), /tenant/);
  }
});

test("labels and ordinals must select the requested PR in the displayed report", async () => {
  const link = "https://github.com/o/r/pull/8";
  const other = "https://github.com/b/r/pull/8";
  const labeled = `1. API: ${link}\n2. Docs: https://github.com/o/r/pull/7`;
  const docs = `1. Docs: ${link}`;
  const unexpected = () => assert.fail("report selection needs no model");
  const ask = { review: unexpected, policy: async () => ({ budget: 8000, ask: unexpected }) };
  const facts = { action: "merge", operation: "merge", roles: {}, timings: {}, immediate: {}, pins: {}, group: false };
  const built = buildApp(signedConfig()),
    questions = built.mergeQuestions!;
  const target = { owner: "o", repo: "r", from: "a".repeat(40), sha: "c".repeat(40) };
  for (const [text, subject, allowed] of [
    [labeled, "docs PR", false],
    [labeled, "API PR", true],
    [labeled.replace("Docs", "API"), "API PR", false],
    [`1. API: #7\n2. Docs: ${link}`, "docs PR", true],
    [`1. Docs: #7\n2. Docs: ${link}`, "docs PR", false],
    [`[Docs](${link})`, "docs one", true],
    [`Docs: ${other} and [Docs](${link})`, "docs PR", false],
    [`API: ${other} and [Docs](${link})`, "docs PR", true],
    [docs, "fourth", false],
    [docs, "fourth please", false],
    [docs, "reviewed update", false],
    [docs, "docs", true],
    [labeled, "fourth", false],
    [labeled, "fourth please", false],
    [labeled, "API please", true],
    [labeled, "first two", false],
    [labeled, "first available", false],
    [labeled, "first, thanks", false],
    [labeled, "fourth PR", false],
    [labeled, "fourth docs PR", false],
    [labeled, "fourth one", false],
    [labeled, "first docs PR in the first report", false],
    [labeled, "first green PR", false],
    [labeled, "first passing one", false],
    [labeled, "first PR in the first report", true],
    [labeled, "first", true],
    [labeled, "second", false],
    [labeled, "first please", true],
    [labeled, "second please", false],
  ] as const) {
    const { sessions, sessionId, threadRef, userReply } = await mergeSession(built);
    const turnId = randomUUID();
    await userReply("Give me a report");
    for (const number of [7, 8])
      await questions.record(testTenant, {
        key: `chat-pr-context:${turnId}:o/r#${number}`,
        threadRef,
        actorId: actor.id,
        ...target,
        number,
      });
    await sessions.append({ sessionId, turnId }, { kind: "AgentMessage", text, body: {} });
    const request = `Merge the ${subject}`;
    const message = { sessionId, reply: await userReply(request) };
    const room = { ...conversation, threadRef };
    const { run } = await built.runs.enqueue({
      sessionId: threadRef,
      request: { actor, conversation: room, surface: "web", text: request, origin: { kind: "human" } },
    });
    const input = currentInstruction(message, run, run, {
      evidence: [{ id: run.id, text: request, confirmed: true }],
      nonPersonal: [],
    });
    const exchange = await readExchange(
      testTenant,
      { ...built, questions, reviews: built.autoPilotReviews! },
      ask,
      run,
      input,
      { ...target, number: 8 },
      Date.now() + 60000,
    );
    assert.ok(exchange.ok);
    const { choices, dialogue } = exchange.evidence;
    const { order } = await dialogue();
    const binding = choices.resolve(new Set(["o/r#8"]), facts, order);
    assert.equal(typeof binding !== "string", allowed, `${request}: ${text}`);
  }
});

test("a group exception covers the full report and each revision belongs to its own PR", async () => {
  const { sessions, sessionId, userReply } = await mergeSession();
  const text = [7, 8, 7, 9].map((n) => `https://github.com/o/r/pull/${n}`).join(" ");
  const post = await sessions.append({ sessionId, turnId: randomUUID() }, { kind: "AgentMessage", text, body: {} });
  const reply = await userReply("Land all except 9");
  const chat = await chatBefore(sessions, { sessionId, reply });
  assert.equal(chat.why, undefined);
  const refs = chat.links.get(post.seq)!;
  assert.deepEqual(refs, ["o/r#7", "o/r#8", "o/r#7", "o/r#9"]);
  const reports = new Map([[1, refs]]);
  const selected = new Set(["o/r#7", "o/r#8"]);
  const group = indexChoices("Land all except 9", reports, 1);
  const evidence = {
    action: "land",
    operation: "land",
    group: true,
    roles: { "o/r#9": "excluded" },
    timings: {},
    immediate: {},
    pins: {},
  };
  assert.equal(typeof group.resolve(selected, evidence), "object");
  assert.equal(group.resolve(new Set(["o/r#7"]), evidence), "group-set");
  const immediate = { "o/r#7": "now", "o/r#8": "now" };
  const now = indexChoices("Land all except 9 now", reports, 1);
  assert.equal(typeof now.resolve(selected, { ...evidence, immediate }), "object");
  const pinned = indexChoices("Land 7 at abcdef1, 8 at ccccccc", reports, 1);
  const roles = { "o/r#7": "pinned", "o/r#8": "pinned" };
  const check = (a: string, b: string) =>
    pinned.resolve(selected, { ...evidence, group: false, roles, pins: { "o/r#7": a, "o/r#8": b } });
  assert.equal(typeof check("abcdef1", "ccccccc"), "object");
  assert.equal(check("ccccccc", "abcdef1"), "pin-binding");
  reports.set(0, ["o/r#6"]);
  const scoped = indexChoices("Land all in this report except #9", reports, 1);
  assert.equal(scoped.resolve(selected, evidence), "group-set");
  const local = { ...evidence, subject: { kind: "all" as const, quote: "all in this report" } };
  const order = [["o/r#6"], ["o/r#7", "o/r#8", "o/r#9"]];
  assert.equal(typeof scoped.resolve(selected, local, order), "object");
  assert.equal(typeof scoped.resolve(new Set([...selected, "o/r#6"]), local, order), "string");
  assert.equal(typeof scoped.resolve(selected, local, [["o/r#7", "o/r#8", undefined]]), "string");
});

test("byte paging keeps the proposal and its files together before the first personal reply", async () => {
  const { sessions, sessionId, userReply } = await mergeSession();
  const turnId = randomUUID();
  const rows = await sessions.appendMany({ sessionId, turnId }, [
    { kind: "UserMessage", text: "船".repeat(1_400_000), hidden: true, body: {} },
    { kind: "AgentMessage", text: "Should I merge the fix?", body: {} },
    { kind: "AgentMessage", variant: "files_delivered", body: { files: [{ artifactId: "report" }] } },
  ]);
  const reply = await userReply("yes");
  const chat = await chatBefore(sessions, { sessionId, reply });
  assert.equal(chat.why, undefined);
  assert.equal(chat.questionRunId, turnId);
  assert.deepEqual(chat.posts[0]?.attachmentIds, ["report"]);
  const project = backwardMessages(reply.seq);
  const files = project(rows.slice(-1), false);
  assert.deepEqual(deliveryOrder([...project(rows.slice(0, -1), true), ...files]), visibleMessages(rows));
  assert.equal(await chat.focus(0), "QM: Should I merge the fix?");
});

test("hidden traffic cannot exhaust a small budget for a short visible proposal", async () => {
  const { sessions, sessionId, userReply } = await mergeSession();
  const writer = { sessionId, turnId: randomUUID() };
  await sessions.append(writer, { kind: "AgentMessage", text: "Merge o/r#7?", body: {} });
  for (let n = 0; n < 8; n++) await sessions.appendMany(writer, hiddenMessages(600));
  const reply = await userReply("yes");
  const users = await sessions.getItems(sessionId, { sinceSeq: 1, messagesOnly: "user" });
  assert.equal(users.length, 4801);
  assert.deepEqual(users.at(-1), reply);
  assert.deepEqual(
    await sessions.getItems(sessionId, { evidenceTenant: testTenant, sinceSeq: 1, messagesOnly: "followUps" }),
    [reply],
  );
  const result = await chatBefore(sessions, { sessionId, reply }, { budget: 1000 });
  assert.equal(result.why, undefined);
  assert.equal(await result.focus(0), "QM: Merge o/r#7?");
  const expired = await chatBefore(sessions, { sessionId, reply }, { deadline: Date.now() - 1 });
  assert.ok(expired.why?.includes("deadline"));
});

test("a compact history fits even when metadata and repeated instructions would each exhaust it", async () => {
  const { sessionId, userReply } = await mergeSession();
  const first = await userReply("Wait for legal");
  const text = "Hold until Monday. ".repeat(2_500);
  const body = { ...first.body, wire: "x".repeat(50_000) };
  const rows = [first, ...Array.from({ length: 400 }, (_, i) => ({ ...first, seq: first.seq + i + 1, text, body }))];
  const reply = { ...first, seq: first.seq + rows.length, text: "Land it" };
  const chat = await chatBefore(
    { getItems: async (_, opts) => rows.filter((r) => r.seq < opts!.beforeSeq!).slice(-opts!.limit!) },
    { sessionId, reply },
  );
  assert.equal(chat.why, undefined);
  const policy = await chat.focus(chat.latestOpening, new Set());
  assert.match(policy, /Wait for legal/);
  assert.equal(policy.split(text).length, 3);
  await assert.rejects(chat.focus(0), /history budget/);
});

test("the byte budget charges a shared instruction prefix only once", async () => {
  const { sessionId, userReply } = await mergeSession();
  const item = await userReply("Wait for legal");
  const prefix = "Check" + " document".repeat(21200) + " #";
  const rows = Array.from({ length: 100 }, (_, i) => ({ ...item, seq: i + 1, text: prefix + (i + 1) }));
  const reply = { ...item, seq: 102, text: "Land 7" };
  rows.push({ ...item, seq: 101, text: "Wait for legal" });
  const chat = await chatBefore(
    { getItems: async (_, o) => rows.filter((r) => r.seq < o!.beforeSeq!).slice(-o!.limit!) },
    { sessionId, reply },
  );
  assert.equal(chat.why, undefined);
  const text = await chat.focus(chat.latestOpening, new Set(), undefined, {
    verified: new Map(rows.map((r, i) => [i, r.seq])),
  });
  assert.ok(text.includes("Wait for legal"));
  const [group] = JSON.parse(text.slice(text.indexOf("["), text.lastIndexOf("]") + 1));
  assert.deepEqual(group, { prefix, first: 1, last: 100 });
  assert.deepEqual(
    Array.from({ length: group.last - group.first + 1 }, (_, i) => group.first + i),
    rows.slice(0, -1).map((row) => row.seq),
  );
  await assert.rejects(chat.focus(0), /history budget/);
});

test("an unselected report's file inventory does not spend the model request budget", async () => {
  const { sessionId, userReply } = await mergeSession();
  const first = await userReply("Do not merge");
  const files = Array.from({ length: 400 }, (_, i) => ({ artifactId: `${i}-${"x".repeat(46_000)}` }));
  const report = {
    ...first,
    seq: 2,
    kind: "AgentMessage" as const,
    variant: "files_delivered" as const,
    body: { files },
  };
  const rows = [first, report, { ...first, seq: 3, text: "Check" }];
  const reply = { ...first, seq: 4, text: "Land it" };
  const chat = await chatBefore({ getItems: async () => rows }, { sessionId, reply });
  assert.equal(chat.why, undefined);
  assert.equal(chat.posts[0]?.attachmentIds?.length, files.length);
  assert.match(await chat.focus(chat.latestOpening, new Set()), /Do not merge/);
});

test("byte paging matches a revision to its original across oversized rows", async (t) => {
  const { sessions, sessionId, userReply } = await mergeSession();
  const writer = { sessionId, turnId: randomUUID() };
  await sessions.appendMany(writer, [
    { kind: "UserMessage", externalId: "1", text: "Hold", body: { speakerId: "U1" } },
    { kind: "UserMessage", text: "船".repeat(1_400_000), body: { speakerId: "U2" } },
    { kind: "Retraction", body: { ts: "1", action: "edited", text: "Wait for legal" } },
  ]);
  const reply = await userReply("Land it");
  const reads = t.mock.method(sessions, "getItems");
  const chat = await chatBefore(sessions, { sessionId, reply });
  assert.equal(chat.why, undefined);
  const rendered = await chat.focus(chat.latestOpening, new Set());
  assert.ok(rendered.includes("Hold") && rendered.indexOf("Wait for legal") > rendered.indexOf("Hold"));
  assert.equal(reads.mock.callCount(), 3);
});

test("cold history reads report text and files without unrelated message metadata", async (t) => {
  const { sessions, sessionId, userReply } = await mergeSession();
  await userReply("Do not merge");
  const body = { note: "x".repeat(65536) };
  const text = "[fix](https://github.com/o/r/pull/7)";
  await sessions.appendMany({ sessionId, turnId: randomUUID() }, [
    ...Array.from({ length: 120 }, () => ({ kind: "AgentMessage" as const, text, body })),
    { kind: "AgentMessage", variant: "files_delivered", body: { ...body, files: [{ artifactId: "report" }] } },
    { kind: "AgentMessage", text: "Hidden", body: { ...body, hidden: true } },
  ]);
  const reply = await userReply("Land it");
  const reads = t.mock.method(sessions, "getItems");
  const chat = await chatBefore(sessions, { sessionId, reply });
  assert.equal(chat.why, undefined);
  assert.equal(chat.posts.length, 120);
  assert.deepEqual(chat.posts.at(-1)?.attachmentIds, ["report"]);
  assert.deepEqual(chat.links.get(chat.posts[0]!.sourceSeq), ["o/r#7"]);
  assert.match(await chat.focus(chat.latestOpening, new Set()), /Do not merge/);
  assert.equal(reads.mock.callCount(), 2);
  const request = await userReply("Check again");
  const next = await chatBefore(sessions, { sessionId, reply: request });
  assert.equal(next.why, undefined);
  assert.equal((await next.focus(0)).split(text).length, 121);
  const batches = reads.mock.calls.filter(({ arguments: [, opts] }) => opts?.seqs);
  assert.ok(batches.length > 0);
  for (const b of batches) for (const row of await b.result!) assert.ok(!Object.hasOwn(row.body, "note"));
});

test("a cold reader reuses old delivered reports and verifies only selected bodies", async (t) => {
  const { sessions, sessionId, userReply } = await mergeSession();
  const writer = { sessionId, turnId: randomUUID() };
  await userReply("Hold until release");
  const text = "[first](https://github.com/o/r/pull/7) " + "x".repeat(65536);
  const [post, , report] = await sessions.appendMany(writer, [
    { kind: "ToolCall", callId: "a", body: { action: "post", text } },
    { kind: "ToolResult", callId: "a", body: { ok: true, files: [{ artifactId: "notes" }] } },
    { kind: "AgentMessage", text: "Not delivered", body: {} },
    { kind: "AgentMessage", text, body: {} },
    ...hiddenMessages(1),
    ...Array.from({ length: 60 }, () => ({ kind: "UserMessage" as const, text: "Status?", body: { speakerId: "U1" } })),
  ]);
  const reply = await userReply("Land 7");
  const cold = () => chatBefore({ ...sessions }, { sessionId, reply });
  const writes = t.mock.method(sessions, "indexReports");
  const original = await cold();
  assert.equal(original.why, undefined);
  assert.equal(writes.mock.callCount(), 1);
  assert.ok(!writes.mock.calls[0]!.arguments[2].some((r) => r.seq === report!.seq));
  const reads = t.mock.method(sessions, "getItems");
  const chat = await cold();
  assert.equal(chat.why, undefined);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(chat.fingerprint, original.fingerprint);
  assert.deepEqual(chat.links, original.links);
  assert.deepEqual(chat.posts, original.posts);
  assert.deepEqual(chat.posts.find((m) => m.sourceSeq === post!.seq)?.attachmentIds, ["notes"]);
  for (const call of reads.mock.calls) assert.ok(!JSON.stringify(await call.result).includes(text));
  assert.match(await chat.focus(chat.latestOpening, new Set()), /Hold until release/);
  assert.equal((await chat.focus(0)).split(text).length, 3);
});

test("wide history pages size the next read from encoded bytes", async (t) => {
  const { sessions, sessionId, userReply } = await mergeSession();
  await userReply("Do not merge");
  const report = {
    kind: "AgentMessage" as const,
    variant: "files_delivered" as const,
    body: { files: [{ artifactId: "x".repeat(65536) }] },
  };
  await sessions.appendMany(
    { sessionId, turnId: randomUUID() },
    Array.from({ length: 120 }, () => report),
  );
  const reply = await userReply("Land it");
  const reads = t.mock.method(sessions, "getItems");
  const chat = await chatBefore(sessions, { sessionId, reply });
  assert.equal(chat.why, undefined);
  assert.match(await chat.focus(chat.latestOpening, new Set()), /Do not merge/);
  assert.deepEqual(
    reads.mock.calls.map(({ arguments: [, opts] }) => opts?.limit),
    [50, 64, 64],
  );
});

test("unresolved deliveries spend the history heap budget before reading older pages", async () => {
  const { sessionId, userReply } = await mergeSession();
  const reply = { ...(await userReply("Land it")), seq: 101 };
  const page = Array.from({ length: 50 }, (_, i) => ({
    ...reply,
    seq: 51 + i,
    kind: "AgentMessage" as const,
    variant: "files_delivered" as const,
    body: { files: [{ artifactId: `${i}-${"x".repeat(4096)}` }] },
  }));
  let reads = 0;
  const store = { getItems: async () => (reads++ ? [] : page) };
  const chat = await chatBefore(store, { sessionId, reply }, { workers: 100_000 });
  assert.match(chat.why ?? "", /history memory budget/);
  assert.equal(reads, 1);
});

test("a conflicting author cannot hide an earlier hold", async () => {
  const { sessions, sessionId } = await mergeSession();
  const body = { speakerId: "U1" };
  const [, reply] = await sessions.appendMany({ sessionId, turnId: randomUUID() }, [
    { kind: "UserMessage", author: "U2", text: "Hold", body },
    { kind: "UserMessage", text: "Land it", body },
  ]);
  assert.ok((await chatBefore(sessions, { sessionId, reply: reply! })).why?.includes("who gave"));
});

test("unreadable instructions in an earlier attachment hold even across a speaker change", async () => {
  const { built, sessionId } = await mergeSession();
  const writer = { sessionId, turnId: randomUUID() };
  const body = { speakerId: "U1", attachments: [{ artifactId: randomUUID() }] };
  await built.sessions.append(writer, { kind: "UserMessage", text: "", body });
  for (const speakerId of ["U1", "U2"]) {
    await built.sessions.append(writer, { kind: "SteeringMessage", text: "Status", body: { speakerId } });
    const reply = await built.sessions.append(writer, {
      kind: "UserMessage",
      text: "Land it",
      body: { speakerId: "U1" },
    });
    assert.ok((await chatBefore(built.sessions, { sessionId, reply })).why?.includes("attachment"));
  }
});

test("a hidden reply closes a published post without suppressing the next visible reply", async () => {
  const { sessions, sessionId } = await mergeSession();
  const writer = { sessionId, turnId: randomUUID() };
  await sessions.appendMany(writer, [
    { kind: "ToolCall", callId: "p", body: { action: "post", text: "Published" } },
    { kind: "ToolResult", callId: "p", body: { ok: true } },
    { kind: "AgentMessage", text: "Private", body: { hidden: true } },
    { kind: "AgentMessage", text: "Visible" },
    { kind: "ToolCall", callId: "h", body: { action: "post", text: "Hidden delivery" } },
    { kind: "ToolResult", callId: "h", body: { hidden: true, ok: true } },
    { kind: "AgentMessage", text: "Private after a hidden receipt" },
  ]);
  await sessions.appendMany({ sessionId }, [
    { kind: "ToolCall", callId: "n", body: { action: "post", text: "Unassociated" } },
    { kind: "ToolResult", callId: "n", body: { ok: true } },
    { kind: "AgentMessage", text: "Private after an unassociated post" },
  ]);
  const reply = await sessions.append(writer, { kind: "UserMessage", text: "yes", body: { speakerId: "U1" } });
  const chat = await chatBefore(sessions, { sessionId, reply });
  assert.equal(chat.why, undefined);
  assert.deepEqual(
    chat.posts.map((m) => m.text),
    ["Published", "Visible"],
  );
  const shared = visibleMessages(await sessions.getItems(sessionId, { beforeSeq: reply.seq }));
  assert.deepEqual(
    shared.map((m) => m.text),
    ["Published", "Visible"],
  );
});

test("paging across hidden boundaries preserves the next reply after a successful post", async (t) => {
  const { sessions, sessionId, userReply } = await mergeSession();
  await sessions.appendMany({ sessionId, turnId: randomUUID() }, [
    { kind: "ToolCall", callId: "p", body: { action: "post", text: "The original status" } },
    { kind: "ToolResult", callId: "p", body: { ok: true } },
    ...Array.from({ length: 100 }, () => ({
      kind: "AgentMessage" as const,
      text: "Internal note",
      body: { hidden: true },
    })),
    { kind: "SteeringMessage", text: "Internal steer", body: { hidden: true } },
    { kind: "AgentMessage", text: "Still waiting for sign-off", body: {} },
  ]);
  const reply = await userReply("yes");
  const pages = t.mock.method(sessions, "getItems");
  const chat = await chatBefore(sessions, { sessionId, reply });
  assert.ok(pages.mock.callCount() > 1);
  assert.equal(chat.why, undefined);
  assert.deepEqual(
    chat.posts.map((m) => m.text),
    ["The original status", "Still waiting for sign-off"],
  );
});

test("a non-personal steer still separates a post from the next page of reports", async () => {
  const { sessions, sessionId } = await mergeSession();
  const ref = { sessionId, turnId: randomUUID() };
  await sessions.append(ref, { kind: "ToolCall", callId: "p", body: { action: "post", text: "Ready" } });
  await sessions.append(ref, { kind: "ToolResult", callId: "p", body: { ok: true } });
  const update = await sessions.append(ref, {
    kind: "SteeringMessage",
    text: "Internal",
    author: "U1",
    body: {},
  });
  await sessions.appendMany(
    ref,
    Array.from({ length: 50 }, (_, i) => ({ kind: "AgentMessage" as const, text: `Changed ${i}`, body: {} })),
  );
  const reply = await sessions.append(ref, { kind: "SteeringMessage", text: "Land", body: { speakerId: "U1" } });
  const chat = await chatBefore(sessions, { sessionId, reply, nonPersonal: [update] });
  assert.equal(chat.why, undefined);
  assert.equal(chat.posts.length, 51);
  assert.equal(chat.posts[1]?.text, "Changed 0");
});

test("repeated bot restrictions stay in position without duplicating text", async () => {
  const { sessions, sessionId, userReply } = await mergeSession();
  const reply = await userReply("Merge #7");
  const row = { ...reply, kind: "SteeringMessage" as const, author: "U2", body: { speakerId: "U2" } };
  const update = "Wait for release review";
  const nonPersonal = Array.from({ length: 201 }, (_, i) => ({
    ...row,
    seq: reply.seq + i + 1,
    text: i === 100 ? "Do not merge" : update,
  }));
  const chat = await chatBefore(sessions, { sessionId, reply, nonPersonal }, { budget: 150 });
  assert.equal(chat.why, undefined);
  const policy = await chat.focus(0, new Set());
  const repeated = { text: update, repeats: 100 };
  assert.deepEqual(JSON.parse(policy.slice(policy.indexOf("["))), [repeated, "Do not merge", repeated]);
});

test("steering counts delivery time, not suppressed replies or file markers", async () => {
  const { sessions, sessionId } = await mergeSession();
  const ref = { sessionId, turnId: randomUUID() };
  const start = await sessions.append(ref, { kind: "UserMessage", text: "Check", body: { speakerId: "U1" } });
  await sessions.append(ref, { kind: "ToolCall", callId: "p", body: { action: "post", text: "Ready" } });
  const receipt = await sessions.append(ref, { kind: "ToolResult", callId: "p", body: { ok: true } });
  await sessions.append(ref, { kind: "AgentMessage", text: "Suppressed", body: {} });
  await sessions.append(ref, {
    kind: "AgentMessage",
    variant: "files_delivered",
    body: { files: [{ artifactId: "f" }] },
  });
  const reply = await sessions.append(ref, { kind: "SteeringMessage", text: "Land", body: { speakerId: "U1" } });
  const check = (at: number) =>
    chatBefore(
      {
        getItems: async (id, opts) =>
          (await sessions.getItems(id, opts)).map((item) => ({
            ...item,
            createdAt: item.seq,
            ...(item.postReceipt ? { postReceipt: { ...item.postReceipt, createdAt: item.postReceipt.seq } } : {}),
          })),
      },
      { sessionId, reply, prior: [{ ...start, createdAt: start.seq }], at },
    );
  const visible = await check(receipt.seq);
  assert.equal(visible.why, undefined);
  assert.equal(await visible.focus(0), "Person: Check\n\nQM: Ready");
  const early = await check(receipt.seq - 1);
  assert.equal(early.why, undefined);
  assert.equal(await early.focus(0), "Person: Check");
});

test("older reports are retrieved together only on demand and a changed report cannot be substituted", async () => {
  const { sessions, sessionId, userReply } = await mergeSession();
  const add = async (n: number) =>
    sessions.appendMany({ sessionId, turnId: randomUUID() }, [
      { kind: "UserMessage", text: `Check ${n}`, body: { speakerId: "U1" } },
      { kind: "AgentMessage", text: `Report on ${n}`, body: {} },
    ]);
  for (const n of [7, 8, 9]) await add(n);
  const reply = await userReply("The first one");
  const reads: number[] = [];
  const stop = new AbortController();
  const chat = await chatBefore(
    {
      getItems: async (id, opts) => {
        const items = await sessions.getItems(id, opts);
        if (opts?.seqs) {
          reads.push(items.length);
          if (reads.length === 1) return items.map((item) => ({ ...item, text: "Changed" }));
        }
        return items;
      },
    },
    { sessionId, reply },
    { signal: stop.signal },
  );
  assert.equal(chat.why, undefined);
  assert.equal(await chat.focus(4), "Person: Check 9\n\nQM: Report on 9");
  assert.deepEqual(reads, []);
  await assert.rejects(chat.focus(0), /changed or disappeared/);
  assert.match(await chat.focus(2), /Report on 8/);
  assert.match(await chat.focus(0), /Report on 7/);
  assert.match(await chat.focus(0), /Report on 8/);
  stop.abort();
  await assert.rejects(chat.focus(0), /cancelled/);
  assert.deepEqual(reads, [2, 1, 1]);
});

test("repeated historical questions fit without dropping or reordering restrictions", async () => {
  const { sessions, sessionId } = await mergeSession();
  const ids = Array.from({ length: 60 }, (_, i) => `#${i}`);
  const messages = [
    "Never land docs",
    ...ids.map((id) => `Check the status of change ${id}`),
    "Hold all work",
    "Check the badge",
    "Merge",
  ];
  const items = await sessions.appendMany(
    { sessionId, turnId: randomUUID() },
    messages.map((text) => ({ kind: "UserMessage" as const, text, body: { speakerId: "U1" } })),
  );
  const reply = items.at(-1)!;
  const chat = await chatBefore(sessions, { sessionId, reply }, { budget: 550 });
  assert.equal(chat.why, undefined);
  assert.equal(await chat.focus(62), "Person: Check the badge");
  const policy = await chat.focus(62, new Set());
  const restore = (text: string) => {
    const entries = JSON.parse(text.slice(text.indexOf("["), text.lastIndexOf("]") + 1));
    return entries.flatMap(
      (
        entry:
          string | { prefix: string; suffixes: (string | number)[] } | { prefix: string; first: number; last: number },
      ) => {
        if (typeof entry === "string") return [entry];
        if ("first" in entry)
          return Array.from({ length: entry.last - entry.first + 1 }, (_, i) => entry.prefix + (entry.first + i));
        return entry.suffixes.map((suffix) => entry.prefix + suffix);
      },
    );
  };
  assert.deepEqual(restore(policy), messages.slice(0, -2));
  assert.ok(policy.length < JSON.stringify(messages.slice(0, -2)).length);
  assert.ok(policy.endsWith("Person: Check the badge"));
  const verified = new Map(ids.map((_, i) => [i + 1, i]));
  const compact = await chat.focus(62, new Set(), undefined, { verified });
  assert.deepEqual(restore(compact), messages.slice(0, -2));
  assert.ok(compact.length < policy.length);
  const bounded = await chatBefore(sessions, { sessionId, reply }, { budget: 120 });
  assert.equal(bounded.why, undefined);
  assert.deepEqual(restore(await bounded.focus(62, new Set(), undefined, { verified })), messages.slice(0, -2));
  verified.delete(15);
  assert.deepEqual(restore(await chat.focus(62, new Set(), undefined, { verified })), messages.slice(0, -2));
  await assert.rejects(chat.focus(0), /history budget/);
});

test("numbered instructions retain every condition in order without repeating the wording", async () => {
  const { sessions, sessionId, userReply } = await mergeSession();
  const rows = Array.from({ length: 100 }, (_, i) => `Hold batch ${i + 1} for ${i * i + 20} days`);
  const questions = Array.from({ length: 100 }, (_, i) => `How is #${i} looking today?`);
  const messages = [...rows.slice(0, 50), "Stop all merges", ...questions, ...rows.slice(50)];
  await sessions.appendMany(
    { sessionId, turnId: randomUUID() },
    messages.map((text) => ({ kind: "UserMessage", text, body: { speakerId: "U1" } })),
  );
  await userReply("Status?");
  const chat = await chatBefore(sessions, { sessionId, reply: await userReply("Land 7") }, { budget: 500 });
  assert.equal(chat.why, undefined);
  const policy = await chat.focus(chat.latestOpening, new Set());
  const entries = JSON.parse(policy.slice(policy.indexOf("["), policy.lastIndexOf("]") + 1));
  assert.deepEqual(
    entries.flatMap(
      (entry: string | { words: [string, { first: number; last: number }, string, number[]?, string?] }) => {
        if (typeof entry === "string") return [entry];
        const [prefix, range, middle, values, suffix] = entry.words;
        return Array.from({ length: range.last - range.first + 1 }, (_, i) =>
          [prefix, range.first + i, middle, values?.[i], suffix].join(""),
        );
      },
    ),
    messages,
  );
});

test("long histories retain the earliest hold across repeated and distinct reports", async (t) => {
  for (const distinct of [false, true]) {
    const { sessions, sessionId } = await mergeSession();
    const writer = { sessionId, turnId: randomUUID() };
    const body = { speakerId: "U1" };
    await sessions.append(writer, { kind: "UserMessage", text: "Do not merge", body });
    for (const n of [100, 600, 1800]) {
      await sessions.appendMany(
        writer,
        Array.from({ length: n }, (_, i) => [
          { kind: "UserMessage" as const, text: "Status", body },
          { kind: "AgentMessage" as const, text: `https://github.com/o/r/pull/${distinct ? i + 1 : 7}`, body: {} },
        ]).flat(),
      );
      const reply = await sessions.append(writer, { kind: "UserMessage", text: "Merge 7", body });
      const cold = t.mock.method(sessions, "getItems");
      const chat = await chatBefore(sessions, { sessionId, reply });
      assert.deepEqual(
        cold.mock.calls.map(({ arguments: [, opts] }) => opts?.limit),
        [50, 8192],
      );
      cold.mock.restore();
      assert.equal(chat.why, undefined);
      assert.match(await chat.focus(chat.latestOpening, new Set()), /Do not merge/);
      await sessions.append(writer, { kind: "AgentMessage", text: "Not a proposal", body: {} });
      const reads = t.mock.method(sessions, "getItems");
      const refreshed = await chatBefore(sessions, { sessionId, reply, at: reply.createdAt });
      assert.equal(reads.mock.callCount(), 1);
      reads.mock.restore();
      assert.equal(refreshed.why, undefined);
      assert.equal(refreshed.fingerprint, chat.fingerprint);
      assert.deepEqual(refreshed.links, chat.links);
      const premature = t.mock.method(sessions, "getItems");
      const early = await chatBefore(sessions, { sessionId, reply, at: 0 });
      assert.equal(premature.mock.callCount(), 1);
      premature.mock.restore();
      assert.equal(early.why, undefined);
      assert.ok(early.late && early.interrupted);
      assert.deepEqual(early.posts, []);
    }
  }
});

test("full and partial pages use the selected evidence budget even after warming", async () => {
  const { sessions, sessionId } = await mergeSession();
  const writer = { sessionId, turnId: randomUUID() },
    body = { speakerId: "U1" };
  await sessions.appendMany(
    writer,
    Array.from({ length: 100 }, () => ({ kind: "UserMessage" as const, text: "Status", body })),
  );
  for (const count of [100, 101]) {
    const reply = await sessions.append(writer, { kind: "UserMessage", text: "yes", body });
    for (const store of [sessions, { getItems: sessions.getItems }]) {
      const result = await chatBefore(store, { sessionId, reply }, { budget: 75 });
      assert.equal(result.why, undefined);
      assert.equal(result.latestOpening, count - 1);
      assert.match(await result.focus(result.latestOpening, new Set()), /Status/);
      await assert.rejects(result.focus(0), /history budget/);
    }
  }
});

test("only a direct candidate can keep paging beyond the exchange budget", async (t) => {
  const { sessions, sessionId, userReply } = await mergeSession();
  await sessions.appendMany(
    { sessionId, turnId: randomUUID() },
    Array.from({ length: 120 }, () => ({
      kind: "AgentMessage" as const,
      text: "Another visible update" + "船".repeat(21_000),
      body: {},
    })),
  );
  const reply = await userReply("yes");
  for (const text of ["yes", "What about https://github.com/o/r/pull/7?", "Land 7"]) {
    const reads = t.mock.method(sessions, "getItems");
    const chat = await chatBefore(sessions, { sessionId, reply: { ...reply, text } }, { budget: 10 });
    const pages = reads.mock.callCount();
    reads.mock.restore();
    if (text === "Land 7") {
      assert.equal(chat.why, undefined);
      assert.ok(chat.overflow);
      await assert.rejects(chat.focus(0), /history budget/);
      assert.equal(pages, 3);
    } else {
      assert.ok(chat.why?.includes("history budget"));
      assert.equal(pages, 1);
    }
  }
});

test("chat receipts must follow the post in its own turn", async () => {
  const { sessions, sessionId, userReply } = await mergeSession();
  const writer = { sessionId, turnId: randomUUID() };
  await sessions.appendMany(writer, [
    { kind: "ToolResult", callId: "early", body: { ok: true } },
    { kind: "ToolCall", callId: "early", body: { action: "post", text: "Early" } },
    { kind: "ToolCall", callId: "other", body: { action: "post", text: "Other turn" } },
  ]);
  await sessions.append(
    { sessionId, turnId: randomUUID() },
    { kind: "ToolResult", callId: "other", body: { ok: true } },
  );
  const chat = await chatBefore(sessions, { sessionId, reply: await userReply("yes") });
  assert.equal(chat.why, undefined);
  assert.deepEqual(chat.posts, []);
  assert.deepEqual(
    visibleMessages(await sessions.getItems(sessionId, {})).filter((m) => m.role === "assistant"),
    chat.posts,
  );
});

test("chat pages skip unrelated results and respect reply boundaries between post and receipt", async (t) => {
  const { sessions, sessionId, userReply } = await mergeSession();
  const turnId = randomUUID();
  await sessions.appendMany({ sessionId, turnId }, [
    { kind: "ToolCall", callId: "late", body: { action: "post", text: "Not shown" } },
    { kind: "AgentMessage", text: "Fallback", body: {} },
    { kind: "ToolResult", callId: "late", body: { ok: true } },
    ...Array.from({ length: 100 }, (_, i) => ({ kind: "ToolResult" as const, callId: `other${i}`, body: {} })),
    ...Array.from({ length: 49 }, () => ({ kind: "AgentMessage" as const, text: "Update", body: {} })),
  ]);
  const reply = await userReply("yes");
  const reads = t.mock.method(sessions, "getItems");
  const chat = await chatBefore(sessions, { sessionId, reply });
  assert.equal(chat.why, undefined);
  assert.equal(chat.posts[0]?.text, "Fallback");
  const pages = await Promise.all(reads.mock.calls.map((call) => call.result!));
  assert.deepEqual(
    pages.map((page) => page.length),
    [50, 1],
  );
});

test("files belong to the last receipt even when its call was on the previous page", async () => {
  const { sessions, sessionId, userReply } = await mergeSession();
  const rows = await sessions.appendMany({ sessionId, turnId: randomUUID() }, [
    { kind: "ToolCall", callId: "a", body: { action: "post", text: "Second to arrive" } },
    { kind: "ToolCall", callId: "b", body: { action: "post", text: "First to arrive" } },
    { kind: "ToolResult", callId: "b", body: { ok: true } },
    { kind: "AgentMessage", variant: "files_delivered", body: { files: [{ artifactId: "first" }] } },
    { kind: "ToolResult", callId: "a", body: { ok: true } },
    { kind: "AgentMessage", variant: "files_delivered", body: { files: [{ artifactId: "report" }] } },
    {
      kind: "AgentMessage",
      variant: "files_delivered",
      body: { files: [{ artifactId: "report" }, { artifactId: "notes" }] },
    },
    ...Array.from({ length: 46 }, () => ({ kind: "AgentMessage" as const, text: "Update", body: {} })),
  ]);
  const chat = await chatBefore(sessions, { sessionId, reply: await userReply("Status?") });
  assert.equal(chat.why, undefined);
  assert.deepEqual(
    chat.posts.map(({ opening: _opening, ...post }) => post),
    visibleMessages(rows),
  );
  assert.deepEqual(chat.posts[0]?.attachmentIds, ["first"]);
  assert.deepEqual(chat.posts[1]?.attachmentIds, ["report", "notes"]);
});

test("delivery receipts agree with the shared projection across pages", async () => {
  for (const [ok, isError, post = "Delivered", updates = 49, interleaved = false] of [
    [true, false, "  ", 48],
    [true, false, "Delivered", 96, true],
    [true, false],
    [false, false],
    [undefined, false],
    [true, true],
    [false, true],
  ] as const) {
    const { sessions, sessionId, userReply } = await mergeSession();
    const writer = { sessionId, turnId: randomUUID() };
    await sessions.appendMany(writer, [
      { kind: "UserMessage", text: "Check", body: { speakerId: "U1" } },
      { kind: "ToolCall", callId: "posted", body: { action: "post", text: post } },
      { kind: "ToolCall", callId: "second", body: { action: "post", text: "First to arrive" } },
      { kind: "ToolResult", callId: "second", isError: !interleaved, body: {} },
      { kind: "ToolResult", callId: "posted", isError, body: { ok } },
      { kind: "AgentMessage", text: "Fallback", body: {} },
      ...Array.from({ length: updates }, (_, i) => ({ kind: "AgentMessage" as const, text: `Update ${i}`, body: {} })),
    ]);
    await assert.rejects(
      sessions.append(writer, { kind: "ToolResult", callId: "posted", body: { ok: !ok } }),
      DuplicateCallError,
    );
    const reply = await userReply("yes");
    const chat = await chatBefore(sessions, { sessionId, reply });
    assert.equal(chat.why, undefined);
    const shared = visibleMessages(await sessions.getItems(sessionId, { beforeSeq: reply.seq })).filter(
      (m) => m.role === "assistant",
    );
    assert.deepEqual(
      chat.posts.map(({ opening: _opening, ...post }) => post),
      shared,
    );
    const first = interleaved ? 1 : 0;
    assert.equal(chat.posts.length, (post.trim() ? updates + 1 : updates) + first);
    assert.equal(chat.posts[first]?.text, !isError && ok !== false ? post.trim() || "Update 0" : "Fallback");
    assert.equal(chat.posts.at(-1)?.text, `Update ${updates - 1}`);
  }
});

test("a split merge question keeps the scope stated before a long tool run", async () => {
  const { sessions, sessionId } = await mergeSession();
  const turnId = randomUUID(),
    id = randomUUID();
  await sessions.appendMany({ sessionId, turnId }, [
    { kind: "UserMessage", text: "status?", body: {} },
    { kind: "ToolCall", callId: "scope", body: { action: "post", text: "Only this revision." } },
    { kind: "ToolResult", callId: "scope", body: { ok: true } },
    { kind: "SteeringMessage", text: "Understood.", body: { speakerId: "U1" } },
    ...Array.from({ length: 105 }, (_, i) => ({ kind: "ToolCall" as const, callId: String(i), body: {} })),
    { kind: "UserMessage", text: "A tool was approved.", hidden: true, body: {} },
    { kind: "ToolCall", callId: "failed", body: { action: "post", text: "hidden text ".repeat(1024) } },
    { kind: "ToolResult", callId: "failed", isError: true, body: { ok: false } },
    { kind: "ToolCall", callId: "question", body: { action: "post", text: "Merge it?" } },
    { kind: "ToolResult", callId: "question", body: { ok: true } },
  ]);
  await sessions.appendMany({ sessionId, turnId: randomUUID() }, [
    { kind: "UserMessage", text: "Worker finished", hidden: true, body: {} },
    { kind: "AgentMessage", text: "The last check passed.", body: {} },
  ]);
  const reply = await sessions.append({ sessionId, turnId: id }, { kind: "UserMessage", text: "yes", body: {} });
  const input = { sessionId, reply };
  const held = await chatBefore(sessions, input, { budget: 1 });
  assert.ok(held.why?.includes("history budget"));
  const chat = await chatBefore(sessions, input, { budget: 100 });
  assert.equal(chat.why, undefined);
  assert.equal(
    await chat.focus(0),
    "Person: status?\n\nQM: Only this revision.\n\nPerson: Understood.\n\nQM: Merge it?\n\nQM: The last check passed.",
  );
});
