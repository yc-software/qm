import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { createPostgresPageStore } from "../src/memory/page-store.ts";
import { PageChanged, PageForgotten, renderPageIndex } from "../src/memory/pages.ts";
import { scopeId } from "../src/types.ts";
import { createAgentTools } from "../src/agent/agent-tools.ts";
import type { Item, NewItem } from "../src/sessions/items.ts";
import type { ToolContext } from "../src/tools/primitives.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testTenant } from "./support/test-tenant.ts";

const by = { actorId: "U1", source: "tool" as const };
const draft = (name: string, body: string) => ({ name, description: `About ${name}`, type: "project" as const, body });

test("forgetting a page bars its source messages from every later automatic write", async () => {
  const store = createPostgresPageStore(testDatabaseUrl()).forTenant(testTenant);
  const bot = scopeId("persona", randomUUID());
  const extract = (seqs: number[]) => ({
    actorId: "bot",
    source: "extract" as const,
    evidence: seqs.map((seq) => ({ sessionId: "S1", seq })),
  });
  const leave = await store.create(bot, draft("Medical leave", "Out until March"), extract([3, 4]));
  const desk = await store.create(bot, draft("Desk", "Sits by the window"), extract([5]));
  await store.forget(bot, leave.slug, by);
  assert.deepEqual([...(await store.forgottenMessages(bot, "S1"))].sort(), [3, 4]);
  await assert.rejects(store.create(bot, draft("Time away", "Back in spring"), extract([4, 9])), PageForgotten);
  await assert.rejects(
    store.write(bot, desk.slug, draft("Desk", "Window seat, out until March"), { ...extract([4]), ifVersion: 1 }),
    PageForgotten,
  );
  const kept = await store.write(bot, desk.slug, draft("Desk", "Window seat, row 2"), {
    ...extract([9]),
    ifVersion: 1,
  });
  assert.equal(kept.version, 2);
  assert.deepEqual(
    (await store.evidence(bot, desk.slug)).map((e) => e.seq),
    [5, 9],
  );
});

test("pages version on every write, refuse stale edits and stay forgotten", async () => {
  const store = createPostgresPageStore(testDatabaseUrl()).forTenant(testTenant);
  const bot = scopeId("persona", randomUUID());
  const first = await store.create(
    bot,
    draft(
      "Orientation schedule",
      "Monday at 10. See [[ onboarding-buddies |buddies]], not `[[badges]]`.\n```\n[[desks]]\n```",
    ),
    by,
  );
  assert.equal(first.slug, "orientation-schedule");
  assert.deepEqual(first.links, ["onboarding-buddies"]);
  assert.equal((await store.create(bot, draft("Orientation schedule", "dupe"), by)).slug, "orientation-schedule-2");

  const moved = await store.write(bot, first.slug, draft("Orientation schedule", "Tuesday at 10."), {
    ...by,
    ifVersion: 1,
  });
  assert.equal(moved.version, 2);
  await assert.rejects(
    store.write(bot, first.slug, draft("Orientation schedule", "stale Monday"), { ...by, ifVersion: 1 }),
    (e: unknown) => e instanceof PageChanged && e.current?.body === "Tuesday at 10.",
  );
  await assert.rejects(store.write(bot, first.slug, draft("x", "y"), { ...by, ifVersion: null }), PageChanged);

  const gone = await store.forget(bot, first.slug, by);
  assert.equal(gone.version, 3);
  await assert.rejects(
    store.write(bot, first.slug, draft("Orientation schedule", "Tuesday, edited late"), { ...by, ifVersion: 2 }),
    PageForgotten,
  );
  assert.equal(await store.get(bot, first.slug), undefined);
  assert.equal(await store.get(bot, first.slug, 1), undefined);
  assert.deepEqual(
    (await store.revisions(bot, first.slug)).map((r) => r.op),
    ["forget", "edit", "create"],
  );
  assert.deepEqual(
    (await store.forgotten(bot)).map((f) => f.slug),
    [first.slug],
  );
  await assert.rejects(
    store.write(bot, first.slug, draft("Orientation schedule", "Wednesday"), {
      ...by,
      source: "tool",
      ifVersion: null,
    }),
    PageForgotten,
  );
  await assert.rejects(
    store.create(bot, draft("Orientation  Schedule", "Wednesday"), { ...by, source: "extract" }),
    PageForgotten,
  );
  const again = await store.write(bot, first.slug, draft("Orientation schedule", "Wednesday"), {
    ...by,
    source: "web",
    ifVersion: null,
  });
  assert.equal(again.version, 4);
  assert.deepEqual((await store.list(bot)).map((p) => p.slug).sort(), [
    "orientation-schedule",
    "orientation-schedule-2",
  ]);
});

test("legacy notebook facts read as pages, untouched until an edit or forget hands them to a page", async () => {
  const url = testDatabaseUrl();
  const memory = createPostgresMemoryService(url);
  const store = createPostgresPageStore(url).forTenant(testTenant);
  const bot = scopeId("persona", randomUUID());
  await memory.capture(
    bot,
    ["Reminders — when reminder emails go out || Send them Friday at noon.", "Use the blue deck"],
    Date.now(),
    {
      actorId: "U1",
      context: "self",
    },
    { mode: "explicit" },
  );
  const legacy = await store.list(bot);
  assert.deepEqual(
    legacy.map((p) => [p.slug, p.version, p.description, p.body]),
    [
      ["reminders-1", 0, "when reminder emails go out", "Send them Friday at noon."],
      ["use-the-blue-deck-2", 0, "Use the blue deck", "Use the blue deck"],
    ],
  );
  const edited = await store.write(
    bot,
    "reminders-1",
    { ...legacy[0]!, body: "Send them Thursday." },
    { ...by, ifVersion: 0 },
  );
  assert.equal(edited.version, 1);
  await store.forget(bot, "use-the-blue-deck-2", by);
  assert.deepEqual(
    (await store.list(bot)).map((p) => [p.slug, p.body]),
    [["reminders-1", "Send them Thursday."]],
  );
  assert.deepEqual(await memory.facts!(bot), [], "a page that took over or forgot a legacy fact retires it");
  assert.equal(
    renderPageIndex(await store.list(bot)).text,
    "- [Reminders](reminders-1.md) — when reminder emails go out",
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

test("the memory tool edits only pages it has read, never over a newer save or a forget, and only for editors", async () => {
  const store = createPostgresPageStore(testDatabaseUrl()).forTenant(testTenant);
  const bot = scopeId("persona", randomUUID());
  const results: Record<string, unknown>[] = [];
  const memoryTool = (writable: boolean) => {
    const memoryPages = { store, scope: bot, writable, actorId: "U1", seen: new Map<string, number>() };
    const tool = createAgentTools({
      current: { memoryPages } as unknown as ToolContext,
      scopeLabel: bot,
      emit: async (item: NewItem) => {
        if (item.kind === "ToolResult") results.push(item.body ?? {});
        return undefined as Item | undefined;
      },
    }).find((t) => t.name === "memory")!;
    return async (params: Record<string, unknown>) =>
      (
        (await (tool.execute as unknown as (id: string, p: unknown) => Promise<unknown>)("call", params)) as {
          content: Array<{ text: string }>;
        }
      ).content[0]!.text;
  };
  const ada = memoryTool(true);
  const page = await store.create(bot, draft("Laptops", "Pick up at the IT desk from Priya."), {
    ...by,
    actorId: "U2",
  });
  assert.match(
    await ada({ action: "edit", slug: page.slug, old_text: "Priya", new_text: "Omar" }),
    /Read laptops before/,
  );
  assert.match(await ada({ action: "read", slug: "laptops.md" }), /Pick up at the IT desk from Priya/);
  assert.deepEqual(results.at(-1)?.memoryPage, { scope: bot, slug: "laptops", version: 1 });
  await store.write(bot, page.slug, draft("Laptops", "Pick up at the IT desk from Priya. Bring the offer letter."), {
    ...by,
    actorId: "U2",
    ifVersion: 1,
  });
  assert.match(
    await ada({ action: "edit", slug: page.slug, old_text: "Priya", new_text: "Omar" }),
    /changed since version 1/,
  );
  await ada({ action: "read", slug: page.slug });
  assert.match(await ada({ action: "edit", slug: page.slug, old_text: "Priya", new_text: "Omar" }), /version 3/);
  assert.equal((await store.get(bot, page.slug))?.body, "Pick up at the IT desk from Omar. Bring the offer letter.");

  await store.forget(bot, page.slug, { ...by, actorId: "U2" });
  assert.match(
    await ada({ action: "write", slug: page.slug, name: "Laptops", description: "d", body: "Omar again" }),
    /forgotten after you read it/,
  );
  assert.equal(await store.get(bot, page.slug), undefined);
  assert.match(
    await memoryTool(false)({ action: "write", name: "Badges", description: "d", body: "b" }),
    /can't change/,
  );
  assert.deepEqual(await store.list(bot), []);
});
