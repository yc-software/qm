import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgent } from "../src/agent/agent-run.ts";
import { createModelRoutes } from "../src/model/model-route.ts";
import type { AgentTurnInput } from "../src/agent/agent.ts";
import { reconstructMessagesFromHistory } from "../src/agent/replay.ts";
import { storedItem, type Item } from "../src/sessions/items.ts";
import type { ToolContext } from "../src/tools/primitives.ts";
import { personalScope, scopeId } from "../src/types.ts";
import type { MemoryService } from "../src/memory/memory-service.ts";
import { disclosedMemory } from "../src/memory/disclosure.ts";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import {
  PAGE_SELECTOR_PROMPT,
  pageIndex,
  readMemoryPage,
  recallablePages,
  startPageRecall,
  unshownOnPages,
  type RecallablePage,
} from "../src/memory/page-recall.ts";

const scope = personalScope("tester");
const page = (
  id: string,
  kind: RecallablePage["kind"],
  title: string,
  summary = `About ${title}.`,
): RecallablePage => ({
  scope,
  id,
  kind,
  title,
  summary,
  facts: [{ id: `f${id}`, text: `fact on ${title}` }],
});
const pages = [
  page("1", "profile", "Tester"),
  page("2", "area", "Fundraise"),
  page("3", "topic", "Hiring"),
  page("4", "person", "Dana", ""),
];
const labels = new Map([[scope, "tester"]]);
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test("the index carries profile text in full and every other page as one line, within its caps", () => {
  const { block, indexed, alwaysOn } = pageIndex(pages, labels);
  assert.equal(alwaysOn, 1);
  assert.deepEqual(
    indexed.map((p) => p.id),
    ["2", "3", "4"],
  );
  assert.match(block, /fact on Tester/);
  assert.match(block, /- Fundraise \(page 2\): About Fundraise\./);
  assert.match(block, /- Dana \(page 4\)\n/);
  assert.doesNotMatch(block, /fact on Fundraise/);
  const many = pageIndex(
    Array.from({ length: 300 }, (_, i) => page(String(i + 10), "topic", `Topic ${i}`)),
    labels,
  );
  assert.equal(many.indexed.length, 200);
  assert.match(many.block, /100 more pages are not listed/);
  const wide = Array.from({ length: 100 }, (_, i) => page(String(i + 10), "topic", `T${i}`, "x".repeat(400)));
  assert.ok(Buffer.byteLength(pageIndex(wide, labels).block) < 25_200);
  const long = pageIndex([page("9", "profile", "Long", "y".repeat(4_000))], labels).block;
  const clipped = {
    ...page("5", "profile", "Me"),
    facts: [
      { id: "a", text: "Short" },
      { id: "b", text: "z".repeat(3_000) },
    ],
  };
  const other = personalScope("other");
  const recalled = ["a", "b", "f2"].map((id) => ({ scope, id, text: id }));
  const kept = [...recalled.slice(1), { scope: other, id: "a", text: "a" }, { scope, text: "room message" }];
  assert.deepEqual(unshownOnPages([...recalled, ...kept.slice(2)], pageIndex([clipped, pages[1]!], labels)), kept);
  assert.deepEqual(unshownOnPages(recalled, undefined), recalled);
  assert.match(long, /y…\n```\nPage 9 continues; read it with the memory tool for the rest\.$/);
  const empty = pageIndex([], labels).block;
  assert.match(empty, /^## Memory pages\nUse memory for durable facts/);
  assert.doesNotMatch(empty, /Other pages/);
});

function fakeMemory(stored: Array<RecallablePage & { empty?: boolean }>) {
  return {
    stored,
    memory: {
      pages: async () => stored.map(({ id, kind, title, summary }) => ({ id, kind, title, summary, updatedAt: 1 })),
      facts: async () =>
        stored.flatMap(({ id, title, empty }) =>
          empty
            ? []
            : [
                {
                  id: `f${id}`,
                  text: `fact on ${title}`,
                  pageId: id,
                  sources: [scope],
                  createdAt: 1,
                  updatedAt: 1,
                },
              ],
        ),
    } as unknown as MemoryService,
  };
}

test("a page holding no fact stays out of recall", async () => {
  const { memory } = fakeMemory([pages[1]!, { ...pages[3]!, empty: true }]);
  assert.deepEqual(
    (await recallablePages(memory, [scope])).map((p) => [p.id, p.facts.map((fact) => fact.text)]),
    [["2", ["fact on Fundraise"]]],
  );
  assert.equal(await readMemoryPage(memory, [scope], labels, "4", new Set()), null);
});

test("a page the audience can only partly read recalls its title and readable facts, never its summary or hidden facts", async () => {
  const base = createPostgresMemoryService(testDatabaseUrl());
  const by = { actorId: "tester", context: "self" } as const;
  await base.capture(scope, ["Prefers short replies", "Flies United", "Prefers aisle seats"], 1, by, {
    mode: "explicit",
  });
  for (const text of ["Secret profile note", "Secret channel plan"])
    await base.capture(scope, [text], 1, by, {
      mode: "explicit",
      conversationScopeId: scopeId("channel", "C-private"),
      sensitivities: ["sensitive"],
    });
  const [short, united, aisle, note, plan] = (await base.facts!(scope)).map((fact) => fact.id);
  await base.changePages!(
    scope,
    [
      { type: "page", key: "me", kind: "profile", title: "Me", summary: "Summary from the secret note." },
      { type: "move", ids: [short!, note!], page: "me" },
      { type: "page", key: "trips", kind: "topic", title: "Trips", summary: "Summary from the secret plan." },
      { type: "move", ids: [united!, aisle!, plan!], page: "trips" },
    ],
    by,
  );
  const tester = { id: "tester", type: "internal" } as const;
  const view = disclosedMemory(base, {
    actor: tester,
    targetScope: scope,
    nativeScopes: [scope],
    audience: [tester],
    open: true,
  });
  const listed = pageIndex(await recallablePages(view, [scope]), labels);
  const trips = listed.indexed[0]!.id;
  const prompts: string[] = [];
  const pick = async (shown: (string | undefined)[]) => {
    const recall = startPageRecall({
      message: "where am I flying",
      pages: Promise.resolve(listed),
      history: Promise.resolve([]),
      select: async (_system, prompt) => {
        prompts.push(prompt);
        return { modelId: "m", reply: `{"selected_pages":["${trips}"]}` };
      },
      memory: view,
      labels,
      read: new Set(),
    });
    await settle();
    recall.recalled(shown.map((id) => ({ scope, id: id!, text: "" })));
    return { delivered: await recall.take(), attached: recall.record()!.attached };
  };
  const seen = [
    listed.block,
    (await pick([united])).delivered!.text,
    prompts[0]!,
    (await readMemoryPage(view, [scope], labels, trips, new Set()))!,
  ];
  assert.deepEqual(await pick([united, aisle]), { delivered: undefined, attached: [] });
  assert.match(seen[0]!, /Me\nPrefers short replies\n/);
  assert.match(seen[0]!, new RegExp(`- Trips \\(page ${trips}\\)\\n`));
  assert.match(seen[1]!, /Trips\nPrefers aisle seats\n```/);
  assert.match(seen[2]!, new RegExp(`^${trips}: Trips\\n`, "m"));
  assert.match(seen[3]!, /Trips\nFlies United\nPrefers aisle seats\n/);
  for (const text of seen) assert.doesNotMatch(text, /Secret|Summary from/);
});

type Select = NonNullable<Parameters<typeof startPageRecall>[0]["select"]>;

function recall(select: Select | undefined, message = "how is the fundraise going", history: Item[] = []) {
  const notebook = fakeMemory([...pages]);
  const read = new Set<string>();
  return {
    notebook,
    read,
    recall: startPageRecall({
      read,
      message,
      pages: Promise.resolve(pageIndex(pages, labels)),
      history: Promise.resolve(history),
      ...(select ? { select } : {}),
      memory: notebook.memory,
      labels,
    }),
  };
}

test("the selector sees unattached indexed pages and its pick is delivered once, rechecked", async () => {
  const prompts: string[] = [];
  const {
    notebook,
    read,
    recall: picked,
  } = recall(async (system, prompt) => {
    assert.equal(system, PAGE_SELECTOR_PROMPT);
    prompts.push(prompt);
    return { modelId: "claude-sonnet-5-5", reply: '{"selected_pages":["2","99","3","4"]}' };
  });
  read.add("4");
  await settle();
  assert.match(prompts[0]!, /2: Fundraise: About Fundraise\.\n3: Hiring: About Hiring\.\n4: Dana\n/);
  assert.doesNotMatch(prompts[0]!, /1: Tester/);
  notebook.stored.splice(2, 1);
  const delivered = await picked.take();
  assert.match(delivered!.text, /fact on Fundraise/);
  assert.doesNotMatch(delivered!.text, /Hiring|Dana/);
  assert.deepEqual(delivered!.body.memoryPages, ["2"]);
  assert.equal(await picked.take(), undefined);
  const { ms: _ms, ...record } = picked.record()!;
  assert.deepEqual(record, {
    indexed: 3,
    alwaysOn: 1,
    omitted: 0,
    outcome: "selected",
    model: "claude-sonnet-5-5",
    selected: ["2", "3", "4"],
    attached: ["2"],
  });
});

test("one-word messages, surfaced pages and selector failures skip recall without delivering", async () => {
  const never: Select = async () => assert.fail("selector should not run");
  const oneWord = recall(never, "thanks").recall;
  const surfaced: Item[] = [
    storedItem(
      { kind: "Wake", wakeCause: "system", body: { text: "x", memoryPages: ["2", "4"] } },
      { sessionId: "s", seq: 1, createdAt: 1 },
    ),
    storedItem(
      {
        kind: "ToolResult",
        tool: "memory",
        callId: "c",
        body: { action: "read", page: "3", found: true },
      },
      { sessionId: "s", seq: 2, createdAt: 2 },
    ),
  ];
  const seen = recall(never, "how is the fundraise going", surfaced).recall;
  const failing = recall(async () => ({ modelId: "m", reply: "no idea" })).recall;
  const unserved = recall(async () => undefined).recall;
  const off = startPageRecall({ ...recallOpts(), pages: Promise.resolve(undefined) });
  await settle();
  assert.equal(oneWord.record()!.reason, "one_word");
  assert.equal(seen.record()!.reason, "no_pages");
  assert.match(failing.record()!.reason!, /did not return selected_pages: "no idea"/);
  assert.equal(unserved.record()!.reason, "no_model");
  assert.equal(off.record(), undefined);
  for (const r of [oneWord, seen, failing, unserved, off]) assert.equal(await r.take(), undefined);
});

const recallOpts = () => ({
  message: "how is the fundraise going",
  read: new Set<string>(),
  history: Promise.resolve([]),
  memory: fakeMemory([]).memory,
  labels,
});

function anthropicSse(blocks: Array<Record<string, unknown>>, stop: string): Response {
  const events: Array<Record<string, unknown>> = [
    {
      type: "message_start",
      message: { id: "m", type: "message", role: "assistant", content: [], model: "m", stop_reason: null, usage: {} },
    },
  ];
  blocks.forEach((block, index) => {
    const [opened, delta] =
      block.type === "text"
        ? [
            { type: "text", text: "" },
            { type: "text_delta", text: block.text },
          ]
        : [
            { ...block, input: {} },
            { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
          ];
    events.push({ type: "content_block_start", index, content_block: opened });
    events.push({ type: "content_block_delta", index, delta });
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 3 } });
  events.push({ type: "message_stop" });
  const body = events.map((event) => `event: ${event.type as string}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("picked pages arrive at the first model call after the selector finishes and stay in place", async () => {
  const toolUse = (id: string) =>
    anthropicSse([{ type: "tool_use", id, name: "history", input: { query: "x" } }], "tool_use");
  const replies = [toolUse("toolu_1"), toolUse("toolu_2"), anthropicSse([{ type: "text", text: "done" }], "end_turn")];
  const requests: Array<Array<{ role: string; content: unknown }>> = [];
  let ready = false;
  let asked = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    requests.push((JSON.parse(String(init?.body ?? "{}")) as { messages: [] }).messages);
    ready = true;
    return replies[requests.length - 1]!;
  }) as typeof globalThis.fetch;
  const emitted: Item[] = [];
  try {
    await createAgent({ routes: createModelRoutes({ apiKey: "sk-test" }) }).runTurn({
      session: { id: "pages" } as AgentTurnInput["session"],
      runId: "run-pages",
      input: "how is the fundraise going",
      systemPrompt: "BASE",
      history: [],
      tools: { history: async () => ["nothing"] } as unknown as ToolContext,
      scopeLabel: scope as AgentTurnInput["scopeLabel"],
      orgScopeId: "org:test" as AgentTurnInput["orgScopeId"],
      emit: async (item) => {
        const stored = storedItem(item, { sessionId: "pages", seq: emitted.length + 1, createdAt: Date.now() });
        emitted.push(stored);
        return stored;
      },
      recordModelCall: () => {},
      pendingMemory: async () => {
        asked++;
        return ready && asked === 2 ? { text: "PAGES", body: { memoryPages: ["2"] } } : undefined;
      },
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  const texts = (messages: Array<{ role: string; content: unknown }>) =>
    messages.map((m) => JSON.stringify(m.content).replace(',"cache_control":{"type":"ephemeral"}', ""));
  assert.ok(!texts(requests[0]!).some((t) => t.includes("PAGES")));
  const second = texts(requests[1]!);
  assert.match(second.at(-1)!, /PAGES/);
  assert.match(second.at(-2)!, /tool_result/);
  const third = texts(requests[2]!);
  assert.equal(third.filter((t) => t.includes("PAGES")).length, 1);
  assert.deepEqual(third.slice(0, second.length), second);
  const wake = emitted.find((item) => item.kind === "Wake")!;
  assert.deepEqual(wake.body.memoryPages, ["2"]);
  const replayed = reconstructMessagesFromHistory(emitted).map((m) => JSON.stringify(m.content));
  assert.equal(replayed.filter((t) => t.includes("PAGES")).length, 1);
});
