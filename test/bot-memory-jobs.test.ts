import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createPostgresPageStore } from "../src/memory/page-store.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { createBotMemoryJobs } from "../src/personas/bot-memory-jobs.ts";
import { createPostgresBotMemoryJobStore, EXTRACT_IDLE_MS } from "../src/personas/bot-memory-job-store.ts";
import { scopeId } from "../src/types.ts";
import { ambientTenant } from "../src/tenants/context.ts";
import { testDatabaseUrl } from "./support/test-database.ts";

const draft = (name: string, body: string) => ({ name, description: `About ${name}`, type: "project" as const, body });

async function bot(reply: (system: string, prompt: string) => string | Promise<string>, channel = false) {
  const url = testDatabaseUrl();
  const sessions = createPostgresSessionStore(url);
  const stores = createPostgresPageStore(url);
  const pages = stores.forTenant(ambientTenant());
  const personaId = randomUUID();
  const scope = scopeId("persona", personaId);
  const roles = new Map([
    ["U-owner", "owner"],
    ["U-reader", "read"],
  ]);
  const prompts: string[] = [];
  let offset = 0;
  const flags = { on: true };
  const jobs = createBotMemoryJobs({
    store: createPostgresBotMemoryJobStore(url),
    pages: stores,
    sessions,
    personas: {
      role: async (principalId: string) => (roles.get(principalId) ?? null) as never,
      get: async () => ({ id: personaId }) as never,
    },
    flags: { enabled: async () => flags.on },
    agent: {
      oneShot: async (system: string, prompt: string) => {
        prompts.push(prompt);
        return reply(system, prompt);
      },
    },
    now: () => Date.now() + offset,
  });
  const session = channel
    ? await sessions.getOrCreateByThread(`channel:C_TEST:${randomUUID()}`, "channel", scopeId("channel", "C_TEST"))
    : await sessions.getOrCreateByThread(`web:${randomUUID()}`, "dm", scopeId("personal", "U-owner"));
  const say = async (speakerId: string, text: string, note = true) => {
    const item = await sessions.append(
      { sessionId: session.id },
      {
        kind: "UserMessage",
        text,
        author: speakerId,
        body: { speakerId, name: speakerId.slice(2), botMemoryScope: scope },
      },
    );
    await sessions.append(
      { sessionId: session.id },
      { kind: "AgentMessage", text: `ack ${text}`, body: { personaId } },
    );
    if (note) await jobs.noteTurn(ambientTenant(), scope, session.id, item.seq);
    return item;
  };
  const later = (ms: number) => (offset += ms);
  const status = () => jobs.status(ambientTenant(), scope);
  return { sessions, pages, jobs, scope, session, say, later, prompts, flags, roles, status };
}

test("extraction reviews the editors' turns together, skipping readers, earlier messages, deletions and tool output", async () => {
  const t = await bot(
    () =>
      `<page>\n</page>\n\n${JSON.stringify({ changes: [{ op: "create", ...draft("Orientation", "Tuesday, Pier room") }] })}`,
  );
  await t.say("U-owner", "Before Bot memory: my bank PIN is 1234", false);
  await t.say("U-owner", "Orientation moved to Tuesday");
  await t.sessions.append(
    { sessionId: t.session.id },
    { kind: "ToolResult", callId: "c1", text: "TOOL SECRET", body: {} },
  );
  const regret = await t.say("U-owner", "Also my salary is private");
  await t.sessions.append(
    { sessionId: t.session.id },
    { kind: "Retraction", targetSeq: regret.seq, body: { action: "deleted", targetSeq: regret.seq } },
  );
  await t.say("U-reader", "Reader says orientation is Friday");
  await t.say("U-owner", "It's in the Pier room");

  await t.jobs.sweep();
  assert.equal(t.prompts.length, 0, "nothing runs before the idle flush");
  t.later(EXTRACT_IDLE_MS + 1);
  await t.jobs.sweep();

  assert.equal(t.prompts.length, 1);
  for (const said of ["Orientation moved to Tuesday", "It's in the Pier room"])
    assert.ok(t.prompts[0]!.includes(said), said);
  for (const hidden of ["PIN", "TOOL SECRET", "salary", "Friday"]) assert.ok(!t.prompts[0]!.includes(hidden), hidden);
  assert.deepEqual(
    (await t.pages.changedSince(t.scope, 0)).map((c) => [c.slug, c.source, c.sessionId, c.by]),
    [["orientation", "extract", t.session.id, null]],
  );
  const done = await t.status();
  assert.equal(done.pendingSessions, 0);
  assert.equal(done.job?.lastExtract?.outcome, "ok");
  assert.equal(done.job?.extractDueAt, null);
  t.later(EXTRACT_IDLE_MS + 1);
  await t.jobs.sweep();
  assert.equal(t.prompts.length, 1, "a reviewed window is not reviewed again");
});

test("a shared channel contributes only turns addressed to this Bot, including during Dream", async () => {
  const t = await bot(() => JSON.stringify({ changes: [] }), true);
  await t.pages.create(t.scope, draft("Meals", "Lunch"), { actorId: "U-owner", source: "tool" });
  await t.say("U-owner", "Lunch is at noon");
  for (const botMemoryScope of [undefined, scopeId("persona", randomUUID()), t.scope]) {
    await t.sessions.append(
      { sessionId: t.session.id },
      {
        kind: "UserMessage",
        author: "U-owner",
        text: "unrelated aside",
        body: { speakerId: "U-owner", botMemoryScope, overheard: botMemoryScope === t.scope },
      },
    );
  }
  await t.say("U-owner", "Lunch is in room 4");
  t.later(EXTRACT_IDLE_MS + 1);
  await t.jobs.sweep();
  await t.jobs.request(ambientTenant(), t.scope, "dream");
  await t.jobs.sweep();
  assert.equal(t.prompts.length, 2);
  for (const prompt of t.prompts) {
    assert.match(prompt, /Lunch is at noon/);
    assert.doesNotMatch(prompt, /unrelated aside/);
  }
});

test("a failed pass retries with backoff, and standing edits ride with every later pass", async () => {
  let fail = true;
  const t = await bot((system) => {
    if (fail) throw new Error("gateway down");
    return system.startsWith("An editor")
      ? JSON.stringify({ forget: true, changes: [] })
      : JSON.stringify({ changes: [{ op: "create", ...draft("Lockers", "Room 310") }] });
  });
  await t.say("U-owner", "Lockers moved to room 310");
  t.later(EXTRACT_IDLE_MS + 1);
  await t.jobs.sweep();
  let job = (await t.status()).job!;
  assert.equal(job.lastExtract?.outcome, "failed");
  assert.equal(job.extractAttempts, 1);
  assert.ok(job.extractDueAt! > Date.now());
  assert.equal((await t.status()).pendingSessions, 1);

  fail = false;
  await t.jobs.edit(ambientTenant(), t.scope, "Never record anyone's salary", "U-owner");
  t.later(2 * 60_000 + 1);
  await t.jobs.sweep();
  job = (await t.status()).job!;
  assert.equal(job.lastExtract?.outcome, "ok");
  assert.ok(t.prompts.at(-1)!.includes("Never record anyone's salary"));
  assert.deepEqual(
    (await t.pages.list(t.scope)).map((page) => page.slug),
    ["lockers"],
  );
});

test("a scheduled dream merges duplicates, repairs links, sees standing edits, and skips an unchanged notebook", async () => {
  const t = await bot((system) =>
    system.startsWith("You consolidate")
      ? JSON.stringify({
          changes: [
            { op: "merge", into: "orientation", from: ["orientation-day"], ...draft("Orientation", "Tuesday at 10") },
            { op: "create", ...draft("Invented", "not allowed in a dream") },
          ],
        })
      : '{"changes": []}',
  );
  const by = { actorId: "U-owner", source: "tool" as const };
  await t.pages.create(t.scope, draft("Orientation", "Monday at 10"), by);
  await t.pages.create(t.scope, draft("Orientation day", "Tuesday"), by);
  await t.pages.create(t.scope, draft("Buddies", "Ask about [[orientation-day]] first"), by);
  await t.pages.addEdit(t.scope, "Orientation is always in the Pier room", "U-owner");
  await t.say("U-owner", "Orientation is on Tuesday now");

  assert.equal(await t.jobs.request(ambientTenant(), t.scope, "dream"), true);
  await t.jobs.sweep();

  const live = new Map((await t.pages.list(t.scope)).map((page) => [page.slug, page]));
  assert.deepEqual([...live.keys()].sort(), ["buddies", "orientation"]);
  assert.equal(live.get("orientation")!.body, "Tuesday at 10");
  assert.equal(live.get("buddies")!.body, "Ask about [[orientation]] first");
  const dreamt = (await t.status()).job!;
  assert.equal(dreamt.lastDream?.outcome, "ok");
  assert.equal(dreamt.lastDream?.counts?.linksRepaired, 1);
  for (const seen of ["Orientation is on Tuesday now", "always in the Pier room"])
    assert.ok(t.prompts.at(-1)!.includes(seen), seen);

  t.later(25 * 60 * 60_000);
  await t.jobs.sweep();
  assert.equal((await t.status()).job!.lastDream?.reason, "unchanged since last dream");

  t.flags.on = false;
  await t.jobs.request(ambientTenant(), t.scope, "dream");
  await t.jobs.sweep();
  assert.equal((await t.status()).job, null);
});
