import { after, test } from "node:test";
import { installCronQueue } from "../src/cron/job-queue.ts";
import { settle } from "./support/settle.ts";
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
  let offset = 0;
  const now = () => Date.now() + offset;
  const sessions = createPostgresSessionStore(url, { now });
  const stores = createPostgresPageStore(url);
  const pages = stores.forTenant(ambientTenant());
  const personaId = randomUUID();
  const scope = scopeId("persona", personaId);
  const roles = new Map([
    ["U-owner", "owner"],
    ["U-reader", "read"],
  ]);
  const prompts: string[] = [];
  const flags = { on: true, budget: undefined as number | undefined };
  await installCronQueue(url);
  const store = createPostgresBotMemoryJobStore(url);
  const service = createBotMemoryJobs({
    store,
    pages: stores,
    sessions,
    personas: {
      role: async (principalId: string) => (roles.get(principalId) ?? null) as never,
      get: async () => ({ id: personaId }) as never,
    },
    flags: { enabled: async () => flags.on },
    agent: {
      contextTokenBudget: () => flags.budget,
      structured: async (system: string, prompt: string) => {
        prompts.push(prompt);
        return JSON.parse(await reply(system, prompt));
      },
    },
    now,
  });
  after(() => service.stop());
  const sql = (text: string) => store.boss.getDb().executeSql(text);
  const jobs = {
    ...service,
    async sweep() {
      await service.sweep();
      await settle(async () => {
        const busy = await sql(`SELECT 1 FROM pgboss.job WHERE name = 'bot-memory'
          AND (state IN ('created', 'active') OR (state = 'retry' AND start_after <= now()))`);
        return !busy.rows.length;
      });
    },
  };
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
  const status = async () => ({
    job: await store.get(ambientTenant(), scope),
    pendingSessions: (await store.pending(ambientTenant(), scope)).length,
  });
  return { sessions, pages, jobs, scope, session, say, later, prompts, flags, roles, status, sql };
}

test("extraction reviews the editors' turns together, skipping readers, earlier messages, deletions and tool output", async () => {
  const t = await bot(() =>
    JSON.stringify({ changes: [{ op: "create", ...draft("Orientation", "Tuesday, Pier room") }] }),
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
  t.later(24 * 60 * 60_000);
  await t.jobs.sweep();
  assert.equal(t.prompts.length, 2);
  for (const prompt of t.prompts) {
    assert.match(prompt, /Lunch is at noon/);
    assert.doesNotMatch(prompt, /unrelated aside/);
  }
});

test("a model-sized extract defers whole turns and retries without advancing past an oversized turn", async () => {
  const t = await bot(() => '{"changes":[]}');
  t.flags.budget = 2000;
  await t.say("U-owner", "first");
  const long = " blue".repeat(900) + " end";
  await t.say("U-owner", long);
  t.later(EXTRACT_IDLE_MS + 1);
  await t.jobs.sweep();
  assert.equal((await t.status()).job?.lastExtract?.counts?.turnsDeferred, 1);
  assert.doesNotMatch(t.prompts[0]!, /blue/);
  await t.jobs.sweep();
  assert.match((await t.status()).job?.lastExtract?.error ?? "", /^NotebookContextExceeded: .*contextTokenBudget=/);
  assert.equal((await t.status()).pendingSessions, 1);
  t.flags.budget = 4000;
  await t.sql(`UPDATE pgboss.job SET start_after = now() WHERE name = 'bot-memory' AND state = 'retry'`);
  await t.jobs.sweep();
  assert.ok(t.prompts[1]!.includes(`ack ${long}`));
  assert.equal((await t.status()).pendingSessions, 0);
});

test("dream reviews full turns and pages beyond the old windows and records why writes were rejected", async () => {
  const t = await bot((system) =>
    system.startsWith("You consolidate")
      ? '{"changes":[]}'
      : JSON.stringify({
          changes: [
            { op: "create", ...draft("Private", "not an append") },
            { op: "create", name: "Secret", body: "Private" },
            { op: "create", ...draft("New", "once") },
            { op: "create", ...draft("New", "twice") },
          ],
        }),
  );
  for (const name of ["Private", "Second", "Third"])
    await t.pages.create(t.scope, draft(name, " text".repeat(4200)), { actorId: "U-owner", source: "tool" });
  for (let i = 0; i < 22; i++) await t.say("U-owner", `${i} ${" text".repeat(150)} tail`);
  t.later(EXTRACT_IDLE_MS + 1);
  await t.jobs.sweep();
  const counts = (await t.status()).job!.lastExtract!.counts!;
  assert.equal(counts.duplicateCreateRejected, 2);
  assert.equal(counts["invalid: A page needs a one-line description."], 1);
  assert.doesNotMatch(JSON.stringify(counts), /Secret|Private/);
  assert.equal((await t.pages.get(t.scope, "private"))?.version, 1);
  t.later(24 * 60 * 60_000);
  await t.jobs.sweep();
  const dream = (await t.status()).job!.lastDream!.counts!;
  assert.equal(dream.pagesShown, 4);
  assert.equal(dream.evidenceExchanges, 44);
  assert.equal(t.prompts.at(-1)!.match(/ tail/g)?.length, 44);
});

test("dream reads from the first new Bot turn, including the boundary, without replaying older messages", async (ctx) => {
  const t = await bot(() => '{"changes":[]}');
  await t.pages.create(t.scope, draft("Plans", "Friday"), { actorId: "U-owner", source: "tool" });
  await t.say("U-owner", "old plan");
  t.later(1);
  const fresh = await t.say("U-owner", "new plan");
  await t.sql(
    `UPDATE bot_memory_jobs SET dreamed_at = ${fresh.createdAt}, dream_due_at = 0 WHERE scope_id = '${t.scope}'`,
  );
  await t.sql(`UPDATE bot_memory_cursors SET noted_at = ${fresh.createdAt + 1} WHERE scope_id = '${t.scope}'`);
  const reads = ctx.mock.method(t.sessions, "getItems");
  await t.jobs.sweep();
  assert.equal(reads.mock.calls[0]?.arguments[1]?.sinceSeq, fresh.seq);
  assert.match(t.prompts[0]!, /ack new plan/);
  assert.doesNotMatch(t.prompts[0]!, /old plan/);
});

test("dream reports index-only pages and omitted evidence when the model cannot fit both", async () => {
  const t = await bot(() => '{"changes":[]}');
  t.flags.budget = 2000;
  for (const name of ["One", "Two"])
    await t.pages.create(t.scope, draft(name, " text".repeat(1000)), { actorId: "U-owner", source: "tool" });
  await t.say("U-owner", " older".repeat(500));
  await t.say("U-owner", "latest");
  await t.sql(`UPDATE bot_memory_jobs SET dream_due_at = 0 WHERE scope_id = '${t.scope}'`);
  await t.jobs.sweep();
  const counts = (await t.status()).job!.lastDream!.counts!;
  assert.equal(counts.pagesIndexOnly, 1);
  assert.equal(counts.evidenceTurnsOmitted, 1);
  assert.match(t.prompts[0]!, /ack latest/);
  assert.doesNotMatch(t.prompts[0]!, / older/);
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
  const retry = await t.sql(
    `SELECT 1 FROM pgboss.job WHERE name = 'bot-memory' AND state = 'retry' AND start_after > now()`,
  );
  assert.equal(retry.rows.length, 1);
  assert.equal((await t.status()).pendingSessions, 1);

  fail = false;
  await t.jobs.edit(ambientTenant(), t.scope, "Never record anyone's salary", "U-owner");
  await t.sql(`UPDATE pgboss.job SET start_after = now() WHERE name = 'bot-memory' AND state = 'retry'`);
  await t.jobs.sweep();
  job = (await t.status()).job!;
  assert.equal(job.lastExtract?.outcome, "ok");
  assert.ok(t.prompts.at(-1)!.includes("Never record anyone's salary"));
  assert.deepEqual(
    (await t.pages.list(t.scope)).map((page) => page.slug),
    ["lockers"],
  );
});

test("a dream cannot partially merge stale pages or drop a source without a merged body", async () => {
  const by = { actorId: "U-owner", source: "tool" as const };
  const t = await bot(async () => {
    await t.pages.write(t.scope, "day", draft("Day", "Friday"), by);
    return JSON.stringify({
      changes: [
        { op: "merge", into: "event", from: ["room", "day"], body: "Monday in Pier" },
        { op: "merge", into: "day", from: ["room"], body: "Monday in Pier" },
        { op: "merge", into: "event", from: ["room"] },
      ],
    });
  });
  for (const page of [draft("Day", "Monday"), draft("Room", "Pier"), draft("Event", "Dinner")])
    await t.pages.create(t.scope, page, by);
  await t.say("U-owner", "Check dinner details");
  await t.sql(`UPDATE bot_memory_jobs SET dream_due_at = 0 WHERE scope_id = '${t.scope}'`);
  await t.jobs.sweep();
  assert.equal((await t.status()).job?.lastDream?.counts?.stale, 2);
  assert.equal((await t.status()).job?.lastDream?.counts?.versionConflict, 2);
  assert.deepEqual(
    (await t.pages.list(t.scope)).map((p) => [p.slug, p.body, p.version]),
    [
      ["day", "Friday", 2],
      ["event", "Dinner", 1],
      ["room", "Pier", 1],
    ],
  );
});

test("a queued retry waits through a tenant pause without losing the pending session", async () => {
  const t = await bot(() => {
    throw new Error("unavailable");
  });
  await t.say("U-owner", "Remember orientation");
  t.later(EXTRACT_IDLE_MS + 1);
  await t.jobs.sweep();
  await t.sql(`INSERT INTO tenants DEFAULT VALUES`);
  await t.sql(`UPDATE tenants SET settings = '{"serving":false}' WHERE id = qm_bound_tenant()`);
  await t.sql(`UPDATE pgboss.job SET start_after = now() WHERE name = 'bot-memory' AND state = 'retry'`);
  await t.jobs.sweep();
  assert.equal(t.prompts.length, 1);
  await t.sql(`UPDATE tenants SET settings = '{}' WHERE id = qm_bound_tenant()`);
  assert.equal((await t.status()).pendingSessions, 1);
  await t.jobs.sweep();
  assert.equal(t.prompts.length, 2);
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
  await t.pages.create(
    t.scope,
    draft(
      "Buddies",
      "Write `[[orientation-day]]` or [the form]([[orientation-day]]); see [[orientation-day]] first\n\n- Steps\n\n  ```\n  [[orientation-day]]\n  ```",
    ),
    by,
  );
  await t.pages.commitEdit(t.scope, {
    text: "Orientation is always in the Pier room",
    authorId: "U-owner",
    pages: await t.pages.list(t.scope),
    edits: [],
    changes: [],
    forget: false,
  });
  await t.say("U-owner", "Orientation is on Tuesday now");

  t.later(25 * 60 * 60_000);
  await t.jobs.sweep();

  const live = new Map((await t.pages.list(t.scope)).map((page) => [page.slug, page]));
  assert.deepEqual([...live.keys()].sort(), ["buddies", "orientation"]);
  assert.equal(live.get("orientation")!.body, "Tuesday at 10");
  assert.equal(
    live.get("buddies")!.body,
    "Write `[[orientation-day]]` or [the form]([[orientation-day]]); see [[orientation]] first\n\n- Steps\n\n  ```\n  [[orientation-day]]\n  ```",
  );
  const dreamt = (await t.status()).job!;
  assert.equal(dreamt.lastDream?.outcome, "ok");
  assert.equal(dreamt.lastDream?.counts?.linksRepaired, 1);
  for (const seen of [
    "Orientation is on Tuesday now",
    "always in the Pier room",
    "  ```\\n  [[orientation-day]]\\n  ```",
  ])
    assert.ok(t.prompts.at(-1)!.includes(seen), seen);

  t.later(25 * 60 * 60_000);
  await t.jobs.sweep();
  assert.equal((await t.status()).job!.lastDream?.reason, "unchanged since last dream");

  t.flags.on = false;
  t.later(25 * 60 * 60_000);
  await t.jobs.sweep();
  assert.equal((await t.status()).job, undefined);
});
