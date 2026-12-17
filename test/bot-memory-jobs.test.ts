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
const said = (prompt: string) =>
  prompt
    .split("[#")
    .slice(1)
    .map((rest) => Number(rest.slice(0, rest.indexOf(" "))));

async function bot(reply: (system: string, prompt: string) => string | Promise<string>) {
  const url = testDatabaseUrl();
  const sessions = createPostgresSessionStore(url);
  const stores = createPostgresPageStore(url);
  const pages = stores.forTenant(ambientTenant());
  const store = createPostgresBotMemoryJobStore(url);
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
    store,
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
  const session = await sessions.getOrCreateByThread(`web:${randomUUID()}`, "dm", scopeId("personal", "U-owner"));
  const say = async (speakerId: string, text: string, enqueue: boolean) => {
    const item = await sessions.append(
      { sessionId: session.id },
      { kind: "UserMessage", text, author: speakerId, body: { speakerId, name: speakerId.slice(2) } },
    );
    await sessions.append({ sessionId: session.id }, { kind: "AgentMessage", text: `ack ${text}`, body: {} });
    if (enqueue) await jobs.noteTurn(ambientTenant(), scope, session.id, item.seq, speakerId);
    return item;
  };
  const later = (ms: number) => (offset += ms);
  return { sessions, pages, store, jobs, scope, session, say, later, prompts, flags, roles };
}

test("extraction reviews every enqueued editor turn together, skipping readers, unenqueued turns, deletions and tool output", async () => {
  const t = await bot((_system, prompt) =>
    JSON.stringify({
      changes: [
        {
          op: "create",
          from: said(prompt),
          ...draft("Orientation", "Tuesday 10:00 in the Pier room (owner, 2026-12-16)"),
        },
      ],
    }),
  );
  await t.say("U-owner", "Before Bot memory: my bank PIN is 1234", false);
  await t.say("U-owner", "Orientation moved to Tuesday", true);
  await t.sessions.append(
    { sessionId: t.session.id },
    { kind: "ToolResult", callId: "c1", text: "TOOL SECRET", body: {} },
  );
  const regret = await t.say("U-owner", "Also my salary is private", true);
  await t.sessions.append(
    { sessionId: t.session.id },
    { kind: "Retraction", targetSeq: regret.seq, body: { action: "deleted", targetSeq: regret.seq } },
  );
  await t.say("U-reader", "Reader says orientation is Friday", true);
  await t.say("U-owner", "It's in the Pier room", true);

  await t.jobs.sweep();
  assert.equal(t.prompts.length, 0, "nothing runs before the idle flush");
  t.later(EXTRACT_IDLE_MS + 1);
  await t.jobs.sweep();

  assert.equal(t.prompts.length, 1);
  const [prompt] = t.prompts;
  for (const said of ["Orientation moved to Tuesday", "It's in the Pier room"]) assert.ok(prompt!.includes(said), said);
  for (const hidden of ["PIN", "TOOL SECRET", "salary", "Friday"]) assert.ok(!prompt!.includes(hidden), hidden);
  const [page] = await t.pages.list(t.scope);
  assert.equal(page?.slug, "orientation");
  assert.deepEqual(
    (await t.pages.changedSince(t.scope, 0)).map((c) => [c.source, c.sessionId]),
    [["extract", t.session.id]],
  );
  const status = await t.jobs.status(ambientTenant(), t.scope);
  assert.equal(status.pendingSessions, 0);
  assert.equal(status.job?.lastExtract?.outcome, "ok");
  assert.equal(status.job?.extractDueAt, null);
  t.later(EXTRACT_IDLE_MS + 1);
  await t.jobs.sweep();
  assert.equal(t.prompts.length, 1, "a reviewed window is not reviewed again");

  const moved = (await t.sessions.getItems(t.session.id, { kinds: ["UserMessage"] }))[1]!;
  await t.sessions.append(
    { sessionId: t.session.id },
    { kind: "Retraction", targetSeq: moved.seq, body: { action: "deleted", targetSeq: moved.seq } },
  );
  t.later(EXTRACT_IDLE_MS + 1);
  await t.jobs.sweep();
  assert.equal(t.prompts.length, 2, "deleting a reviewed message reopens review");
  assert.ok(
    t.prompts[1]!.includes("DELETED this earlier message; drop anything recorded only from it] Orientation moved"),
  );
});

test("a failed pass retries with backoff, never re-adds a page forgotten after the evidence, and keeps the rest of that evidence", async () => {
  let fail = true;
  const t = await bot((_system, prompt) => {
    if (fail) throw new Error("gateway down");
    return JSON.stringify({
      changes: [
        { op: "create", from: said(prompt), ...draft("Badges", "Pick up at the desk (owner, 2026-12-16)") },
        { op: "create", from: said(prompt), ...draft("Lockers", "Room 310 (owner, 2026-12-16)") },
      ],
    });
  });
  await t.say("U-owner", "Badges are picked up at the desk", true);
  await t.say("U-owner", "Lockers moved to room 310", true);
  t.later(EXTRACT_IDLE_MS + 1);
  await t.jobs.sweep();
  let job = (await t.jobs.status(ambientTenant(), t.scope)).job!;
  assert.equal(job.lastExtract?.outcome, "failed");
  assert.equal(job.lastExtract?.error, "Error");
  assert.equal(job.extractAttempts, 1);
  assert.ok(job.extractDueAt! > Date.now());
  assert.equal((await t.jobs.status(ambientTenant(), t.scope)).pendingSessions, 1);

  const badges = await t.pages.create(t.scope, draft("Badges", "desk"), { actorId: "U-owner", source: "tool" });
  await t.pages.forget(t.scope, badges.slug, { actorId: "U-owner", source: "tool" });
  fail = false;
  t.later(2 * 60_000 + 1);
  await t.jobs.sweep();
  job = (await t.jobs.status(ambientTenant(), t.scope)).job!;
  assert.equal(job.lastExtract?.outcome, "ok");
  assert.equal(job.lastExtract?.counts?.blockedForgotten, 1);
  assert.deepEqual(
    (await t.pages.list(t.scope)).map((page) => page.slug),
    ["lockers"],
  );
});

test("an invalid proposed page is sent back to the model and the turn stays pending until a valid one saves", async () => {
  let valid = false;
  const t = await bot((_system, prompt) =>
    JSON.stringify({
      changes: [
        {
          op: "create",
          ...draft("Parking", "Level 2 after 6pm"),
          ...(valid ? { from: said(prompt) } : { from: said(prompt).slice(0, 1), description: "" }),
        },
      ],
    }),
  );
  await t.say("U-owner", "Parking is on level 2 after 6pm", true);
  t.later(EXTRACT_IDLE_MS + 1);
  await t.jobs.sweep();
  let status = await t.jobs.status(ambientTenant(), t.scope);
  assert.equal(status.job?.lastExtract?.outcome, "failed");
  assert.equal(status.pendingSessions, 1);
  assert.deepEqual(await t.pages.list(t.scope), []);
  assert.ok(t.prompts[1]!.includes("A page needs a one-line description."));

  valid = true;
  t.later(2 * 60_000 + 1);
  await t.jobs.sweep();
  status = await t.jobs.status(ambientTenant(), t.scope);
  assert.equal(status.job?.lastExtract?.outcome, "ok");
  assert.equal(status.pendingSessions, 0);
  assert.deepEqual(
    (await t.pages.list(t.scope)).map((page) => page.slug),
    ["parking"],
  );
});

test("a person forget that lands while extraction is in flight bars the forgotten messages and keeps the rest", async () => {
  let forgetMidPass = async () => {};
  const t = await bot(async (_system, prompt) => {
    await forgetMidPass();
    const [badges, lockers] = said(prompt);
    return JSON.stringify({
      changes: [
        { op: "create", from: [badges], ...draft("Badge pickup", "Front desk (owner, 2026-12-16)") },
        { op: "create", from: [lockers], ...draft("Lockers", "Room 310 (owner, 2026-12-16)") },
      ],
    });
  });
  const badges = await t.say("U-owner", "Badges are picked up at the front desk", true);
  await t.say("U-owner", "Lockers moved to room 310", true);
  const by = { actorId: "U-owner", source: "tool" as const, evidence: [{ sessionId: t.session.id, seq: badges.seq }] };
  const page = await t.pages.create(t.scope, draft("Badges", "front desk"), by);
  forgetMidPass = async () => void (await t.pages.forget(t.scope, page.slug, { actorId: "U-owner", source: "tool" }));
  t.later(EXTRACT_IDLE_MS + 1);
  await t.jobs.sweep();

  const status = await t.jobs.status(ambientTenant(), t.scope);
  assert.equal(status.job?.lastExtract?.outcome, "ok");
  assert.equal(status.job?.lastExtract?.counts?.blockedForgotten, 1);
  assert.equal(status.pendingSessions, 0);
  assert.deepEqual(
    (await t.pages.list(t.scope)).map((p) => p.slug),
    ["lockers"],
  );
});

test("a scheduled dream merges duplicates, repairs links, keeps tombstones, and skips an unchanged notebook", async () => {
  const t = await bot((system, prompt) => {
    if (!system.startsWith("You consolidate")) return '{"changes": []}';
    const version = (slug: string) => Number(prompt.split(`slug="${slug}" version="`)[1]!.split('"')[0]);
    return JSON.stringify({
      changes: [
        {
          op: "merge",
          into: "orientation",
          from: ["orientation-day"],
          versions: { orientation: version("orientation"), "orientation-day": version("orientation-day") },
          ...draft("Orientation", "Tuesday at 10 (owner, 2026-12-16)"),
        },
        { op: "create", ...draft("Secret", "resurrected") },
      ],
    });
  });
  const by = { actorId: "U-owner", source: "tool" as const };
  await t.pages.create(t.scope, draft("Orientation", "Monday at 10"), by);
  await t.pages.create(t.scope, draft("Orientation day", "Tuesday"), by);
  await t.pages.create(t.scope, draft("Buddies", "Ask about [[orientation-day]] first"), by);
  await t.pages.forget(t.scope, (await t.pages.create(t.scope, draft("Secret", "x"), by)).slug, by);
  await t.say("U-owner", "Orientation is on Tuesday now", true);

  assert.equal(await t.jobs.request(ambientTenant(), t.scope, "dream"), true);
  await t.jobs.sweep();

  const live = new Map((await t.pages.list(t.scope)).map((page) => [page.slug, page]));
  assert.deepEqual([...live.keys()].sort(), ["buddies", "orientation"]);
  assert.equal(live.get("orientation")!.body, "Tuesday at 10 (owner, 2026-12-16)");
  assert.equal(live.get("buddies")!.body, "Ask about [[orientation]] first");
  assert.deepEqual((await t.pages.forgotten(t.scope)).map((f) => [f.slug, f.source]).sort(), [
    ["orientation-day", "dream"],
    ["secret", "tool"],
  ]);
  const dreamt = (await t.jobs.status(ambientTenant(), t.scope)).job!;
  assert.equal(dreamt.lastDream?.outcome, "ok");
  assert.equal(dreamt.lastDream?.counts?.linksRepaired, 1);
  assert.ok(t.prompts.at(-1)!.includes("Orientation is on Tuesday now"));

  t.later(25 * 60 * 60_000);
  await t.jobs.sweep();
  assert.equal((await t.jobs.status(ambientTenant(), t.scope)).job!.lastDream?.reason, "unchanged since last dream");

  t.flags.on = false;
  await t.jobs.request(ambientTenant(), t.scope, "dream");
  await t.jobs.sweep();
  assert.equal((await t.jobs.status(ambientTenant(), t.scope)).job, null);
});
