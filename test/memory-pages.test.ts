import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createPostgresPageStore } from "../src/memory/page-store.ts";
import { PageChanged, renderPageIndex } from "../src/memory/pages.ts";
import { applyMemoryEdit } from "../src/personas/bot-memory-edit.ts";
import { scopeId } from "../src/types.ts";
import { createAgentTools } from "../src/agent/agent-tools.ts";
import type { Item, NewItem } from "../src/sessions/items.ts";
import type { ToolContext } from "../src/tools/primitives.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testTenant } from "./support/test-tenant.ts";

const by = { actorId: "U1", source: "tool" as const };
const draft = (name: string, body: string) => ({ name, description: `About ${name}`, type: "project" as const, body });

test("pages version every write, refuse stale writes, and keep history readable after a delete", async () => {
  const store = createPostgresPageStore(testDatabaseUrl()).forTenant(testTenant);
  const bot = scopeId("persona", randomUUID());
  const first = await store.create(
    bot,
    draft("Orientation", "Monday at 10. See [[ buddies |buddies]], not `[[badges]]`.\n```\n[[desks]]\n```"),
    by,
  );
  assert.equal(first.slug, "orientation");
  assert.deepEqual(first.links, ["buddies"]);
  assert.equal((await store.create(bot, draft("Orientation", "dupe"), by)).slug, "orientation-2");
  const moved = await store.write(bot, first.slug, draft("Orientation", "Tuesday at 10."), { ...by, ifVersion: 1 });
  assert.equal(moved.version, 2);
  await assert.rejects(
    store.write(bot, first.slug, draft("Orientation", "stale"), { ...by, ifVersion: 1 }),
    PageChanged,
  );
  assert.equal(await store.remove(bot, first.slug, by), 3);
  assert.equal(await store.get(bot, first.slug), undefined);
  assert.equal((await store.get(bot, first.slug, 2))?.body, "Tuesday at 10.");
  const again = await store.create(bot, draft("Orientation", "Wednesday"), by);
  assert.deepEqual([again.slug, again.version], ["orientation", 4]);
  assert.deepEqual(
    (await store.revisions(bot, "orientation")).map((r) => [r.version, r.op]),
    [
      [4, "create"],
      [3, "delete"],
      [2, "edit"],
      [1, "create"],
    ],
  );
});

test("the index keeps the newest pages within its line and byte limits", () => {
  const pages = Array.from({ length: 5 }, (_, i) => ({
    scope: scopeId("persona", "b"),
    slug: `p${i}`,
    name: `P${i}`,
    description: "d".repeat(40),
    type: "project" as const,
    body: "b",
    version: 1,
    createdAt: i,
    updatedAt: i,
    updatedBy: null,
    links: [],
  }));
  const byLines = renderPageIndex(pages, { maxLines: 2 });
  assert.deepEqual(
    byLines.lines.map((l) => l.slug),
    ["p4", "p3"],
  );
  assert.equal(byLines.omitted, 3);
  assert.equal(renderPageIndex(pages, { maxBytes: 120 }).lines.length, 2);
});

test("a forget edit rewrites pages now, scrubs their history, and stays in force until removed", async () => {
  const store = createPostgresPageStore(testDatabaseUrl()).forTenant(testTenant);
  const bot = scopeId("persona", randomUUID());
  const old = await store.create(bot, draft("Parking", "Lot A"), by);
  await store.remove(bot, old.slug, by);
  const leave = await store.create(bot, draft("Leave", "Sam is on medical leave until March"), by);
  const team = await store.create(bot, draft("Team", "Sam runs onboarding; Sam is on leave"), by);
  await store.write(bot, team.slug, draft("Team", "Sam runs onboarding; Sam is on medical leave"), {
    ...by,
    ifVersion: 1,
  });
  const prompts: string[] = [];
  const agent = (reply: object) => ({
    structured: async (_system: string, prompt: string) => (prompts.push(prompt), reply),
  });
  const forget = await applyMemoryEdit(
    {
      pages: store,
      agent: agent({
        forget: true,
        changes: [
          { op: "delete", slug: leave.slug },
          { op: "update", slug: team.slug, ...draft("Team", "Sam runs onboarding") },
        ],
      }),
    },
    bot,
    "Forget everything about Sam's leave",
    "U-owner",
  );
  assert.deepEqual(
    forget.changes.map((c) => [c.slug, c.op, c.version]),
    [
      ["leave", "delete", 2],
      ["team", "edit", 3],
    ],
  );
  assert.deepEqual(
    (await store.list(bot)).map((p) => [p.slug, p.body]),
    [["team", "Sam runs onboarding"]],
  );
  for (const version of [1, 2]) assert.equal(await store.get(bot, team.slug, version), undefined);
  assert.equal(await store.get(bot, leave.slug, 1), undefined);
  assert.equal((await store.get(bot, old.slug, 1))?.body, "Lot A");
  assert.deepEqual(
    (await store.revisions(bot, team.slug)).map((r) => [r.version, r.source, r.by, r.forgotten]),
    [
      [3, "edit", "U-owner", undefined],
      [2, "tool", "U1", true],
      [1, "tool", "U1", true],
    ],
  );

  await applyMemoryEdit(
    {
      pages: store,
      agent: agent({
        forget: false,
        changes: [{ op: "update", slug: team.slug, ...draft("Team", "Jo runs onboarding") }],
      }),
    },
    bot,
    "Jo owns onboarding now",
    "U-owner",
  );
  assert.equal((await store.get(bot, team.slug, 3))?.body, "Sam runs onboarding", "a correction keeps history");
  assert.ok(prompts[1]!.includes("Forget everything about Sam's leave"), "earlier edits ride with later passes");
  assert.deepEqual(
    (await store.edits(bot)).map((e) => e.text),
    ["Forget everything about Sam's leave", "Jo owns onboarding now"],
  );
  assert.equal(await store.removeEdit(bot, forget.edit.id, "U-owner"), true);
  assert.deepEqual(
    (await store.edits(bot)).map((e) => e.text),
    ["Jo owns onboarding now"],
  );

  await assert.rejects(
    applyMemoryEdit({ pages: store, agent: { structured: async () => "not json" } }, bot, "Forget Jo", "U-owner"),
  );
  assert.equal((await store.edits(bot)).length, 1, "an edit the model couldn't apply isn't stored");
});

test("forget commits nothing on a bad target, concurrent addition, or incomplete notebook", async () => {
  const pages = createPostgresPageStore(testDatabaseUrl()).forTenant(testTenant);
  const bot = scopeId("persona", randomUUID());
  const first = await pages.create(bot, draft("Team", "Sam is on leave"), by);
  const remove = { op: "delete", slug: first.slug };
  const forget = (reply: () => Promise<string>) =>
    applyMemoryEdit(
      { pages, agent: { structured: async () => JSON.parse(await reply()), contextTokenBudget: () => 4000 } },
      bot,
      "Forget Sam's leave",
      "U-owner",
    );
  await assert.rejects(
    forget(async () => JSON.stringify({ forget: true, changes: [remove, { op: "delete", slug: "missing" }] })),
  );
  await assert.rejects(
    forget(async () => {
      await pages.create(bot, draft("Roster", "Sam is on leave"), by);
      return JSON.stringify({ forget: true, changes: [remove] });
    }),
    PageChanged,
  );
  await assert.rejects(
    forget(async () => JSON.stringify({ forget: true, changes: [{ op: "update", ...first }] })),
    /unchanged/,
  );
  await pages.create(bot, draft("Notes", " text".repeat(5000)), by);
  await assert.rejects(
    forget(async () => JSON.stringify({ forget: true, changes: [remove] })),
    /too large/,
  );
  assert.deepEqual(await pages.edits(bot), []);
  assert.deepEqual(await pages.get(bot, first.slug), first);
  assert.equal((await pages.get(bot, first.slug, 1))?.body, first.body);
});

test("a large notebook applies one forget across batches or none if a later batch fails", async () => {
  const pages = createPostgresPageStore(testDatabaseUrl()).forTenant(testTenant);
  const bot = scopeId("persona", randomUUID());
  for (const name of ["Team", "Roster", "Notes"])
    await pages.create(bot, draft(name, `${name} records` + " text".repeat(2100)), by);
  const forget = (fail: boolean) => {
    let calls = 0;
    const structured = async (_system: string, prompt: string) => {
      if (++calls === 3 && fail) throw new Error("model offline");
      const slug = ["Team", "Roster"].find((name) => prompt.includes(`${name} records`))?.toLowerCase();
      return { forget: !!slug, changes: slug ? [{ op: "delete", slug }] : [] };
    };
    return applyMemoryEdit(
      { pages, agent: { structured, contextTokenBudget: () => 4000 } },
      bot,
      "Forget team and roster",
      "U1",
    );
  };
  await assert.rejects(forget(true), /model offline/);
  assert.equal((await pages.list(bot)).length, 3);
  assert.deepEqual(await pages.edits(bot), []);
  await forget(false);
  assert.deepEqual(
    (await pages.list(bot)).map((p) => p.slug),
    ["notes"],
  );
  assert.equal((await pages.edits(bot)).length, 1);
  for (const slug of ["team", "roster"]) assert.equal(await pages.get(bot, slug, 1), undefined);
});

test("memory_pages sits beside the memory tool, writes only pages it has read, and only for editors", async () => {
  const store = createPostgresPageStore(testDatabaseUrl()).forTenant(testTenant);
  const bot = scopeId("persona", randomUUID());
  let access: { writable: boolean } | undefined = { writable: true };
  const pagesTool = (writable: boolean) => {
    const recheck = async () => access;
    const seen = new Map<string, number>();
    const memoryPages = { store, scope: bot, writable, recheck, actorId: "U1", seen, agent: {} };
    const tools = createAgentTools({
      current: { memoryPages } as unknown as ToolContext,
      scopeLabel: bot,
      emit: async (_item: NewItem) => undefined as Item | undefined,
    });
    assert.ok(tools.some((t) => t.name === "memory"));
    const tool = tools.find((t) => t.name === "memory_pages")!;
    return async (params: Record<string, unknown>) =>
      (
        (await (tool.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("call", params)) as {
          content: Array<{ text: string }>;
        }
      ).content[0]!.text;
  };
  const ada = pagesTool(true);
  const page = await store.create(bot, draft("Laptops", "Pick up from Priya."), { ...by, actorId: "U2" });
  const replace = {
    action: "write",
    slug: page.slug,
    name: "Laptops",
    description: "d",
    type: "reference",
    body: "From Omar.",
  };
  assert.match(await ada({ ...replace, type: undefined }), /requires `type`/);
  const remove = { action: "delete", slug: page.slug };
  assert.match(await ada(remove), /Read laptops before/);
  assert.match(await ada(replace), /Read laptops before/);
  assert.match(await ada({ action: "read", slug: "laptops" }), /Pick up from Priya/);
  await store.write(bot, page.slug, draft("Laptops", "Pick up from Priya on Monday."), { ...by, ifVersion: 1 });
  assert.match(await ada(replace), /changed since version 1/);
  assert.match(await ada(remove), /changed since version 1/);
  await ada({ action: "read", slug: page.slug });
  assert.match(await ada(replace), /version 3/);
  assert.match(await pagesTool(false)({ action: "edit", instruction: "Forget laptops" }), /can't change/);
  assert.match(await pagesTool(false)({ action: "list" }), /Laptops/);
  access = { writable: false };
  assert.match(await ada(remove), /can't change/);
  access = undefined;
  assert.match(await ada({ action: "list" }), /aren't available/);
  access = { writable: true };
  assert.match(await ada(remove), /Deleted laptops/);
});
