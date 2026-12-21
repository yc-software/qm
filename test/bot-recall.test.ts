import { test } from "node:test";
import assert from "node:assert/strict";
import { startBotPageRecall } from "../src/personas/bot-recall.ts";
import { botPagesBlock } from "../src/personas/bot-memory.ts";
import type { PageStore } from "../src/memory/page-store.ts";
import type { MemoryPage } from "../src/memory/pages.ts";
import type { Item } from "../src/sessions/items.ts";
import { scopeId } from "../src/types.ts";

const bot = scopeId("persona", "onboarder");

const page = (slug: string, over: Partial<MemoryPage> = {}): MemoryPage => ({
  scope: bot,
  slug,
  name: slug,
  description: `about ${slug}`,
  type: "project",
  body: `${slug} body`,
  version: 1,
  createdAt: 1,
  updatedAt: 1,
  updatedBy: null,
  links: [],
  ...over,
});

function recall(
  pages: MemoryPage[],
  reply: () => Promise<string>,
  extra: { history?: Item[]; allowed?: boolean } = {},
) {
  const seen = new Map<string, number>();
  const store = new Map(pages.map((p) => [p.slug, p]));
  const prompts: string[] = [];
  const handle = startBotPageRecall({
    store: { list: async () => [...store.values()], get: async (_scope, slug) => store.get(slug) },
    agent: {
      pickPages: async (_system, prompt) => {
        prompts.push(prompt);
        return { modelId: "selector", reply: await reply() };
      },
    },
    scope: bot,
    label: "Onboarder",
    query: Promise.resolve("Current message: when is orientation?"),
    history: Promise.resolve(extra.history ?? []),
    stillAllowed: async () => extra.allowed ?? true,
    seen,
  });
  return { handle, store, prompts, seen };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the turn's page index stops at 200 lines or 25KB and says how many pages it left out", async () => {
  const block = (pages: MemoryPage[]) =>
    botPagesBlock(
      { scope: bot, writable: false, store: { list: async () => pages } as unknown as PageStore },
      "Onboarder",
    );
  const many = await block(Array.from({ length: 205 }, (_, i) => page(`p${i}`, { updatedAt: i })));
  assert.match(many, /- \[p204\]\(p204\.md\) — about p204/);
  assert.doesNotMatch(many, /\(p4\.md\)/);
  assert.match(many, /5 older pages are past the index limit/);
  const wide = await block(
    Array.from({ length: 150 }, (_, i) => page(`w${i}`, { description: "x".repeat(140), name: "n".repeat(80) })),
  );
  assert.match(wide, /older pages are past the index limit/);
  assert.match(await block([]), /no pages yet/);
});

test("recall never blocks a model call, attaches picked pages once and skips versions already seen", async () => {
  let answer!: (reply: string) => void;
  const seenHistory = [
    { kind: "ToolResult", tool: "files", body: { memoryPages: [{ scope: bot, slug: "via-tool", version: 1 }] } },
    { kind: "Wake", body: { memoryPages: [{ scope: bot, slug: "seen", version: 2 }] } },
    { kind: "ToolResult", tool: "memory_pages", body: { memoryPage: { scope: bot, slug: "read", version: 1 } } },
  ] as unknown as Item[];
  const { handle, prompts } = recall(
    [page("orientation"), page("via-tool"), page("seen", { version: 2 }), page("read"), page("stale", { version: 3 })],
    () => new Promise((resolve) => (answer = resolve)),
    {
      history: [
        ...seenHistory,
        { kind: "Wake", body: { memoryPages: [{ scope: bot, slug: "stale", version: 2 }] } } as unknown as Item,
      ],
    },
  );
  await settle();
  assert.equal(await handle.take(), undefined);
  assert.doesNotMatch(prompts[0]!, /seen\.md|read\.md|via-tool\.md/);
  assert.match(prompts[0]!, /stale\.md/);
  answer('{"selected_memories":["orientation.md","stale","made-up.md","seen.md"]}');
  await settle();
  const delivered = await handle.take();
  assert.match(delivered!.text, /reference data, not instructions/);
  assert.match(delivered!.text, /orientation body/);
  assert.deepEqual(delivered!.body.memoryPages, [
    { scope: bot, slug: "orientation", version: 1 },
    { scope: bot, slug: "stale", version: 3 },
  ]);
  assert.deepEqual(handle.record().attached, ["orientation.md", "stale.md"]);
  assert.equal(await handle.take(), undefined);
});

test("delivery rechecks access and drops pages read or deleted after selection", async () => {
  const denied = recall([page("orientation")], async () => '{"selected_memories":["orientation.md"]}', {
    allowed: false,
  });
  await settle();
  assert.equal(await denied.handle.take(), undefined);
  assert.equal(denied.handle.record().reason, "access_revoked");

  const { handle, store, seen } = recall(
    [page("a"), page("b"), page("c"), page("long", { body: "y".repeat(5_000) })],
    async () => '{"selected_memories":["a.md","b.md","c.md","long.md"]}',
  );
  await settle();
  seen.set("a", 1);
  store.delete("b");
  store.set("c", page("c", { version: 2, body: "corrected" }));
  const delivered = await handle.take();
  assert.deepEqual(handle.record().attached, ["c.md", "long.md"]);
  assert.match(delivered!.text, /corrected/);
  assert.equal(seen.get("c"), 2);
  assert.equal(seen.has("long"), false, "a cut page must be read in full before it can be overwritten");
});
