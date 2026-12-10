import { test } from "node:test";
import assert from "node:assert/strict";
import { classifiedMemory } from "../src/memory/classification.ts";
import { disclosedMemory, MemoryDisclosureDenied } from "../src/memory/disclosure.ts";
import { MemoryFactsMissing, MemoryPageRefused } from "../src/memory/facts.ts";
import {
  ORGANIZE_REQUEST,
  PageProposalFailed,
  pageSummaries,
  proposePageChanges,
} from "../src/memory/page-proposal.ts";
import { pagedNotebook, parsePageChanges } from "../src/memory/pages.ts";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { personalScope, scopeId } from "../src/types.ts";
import { testDatabaseUrl } from "./support/test-database.ts";

const scope = personalScope("alice");
const by = { actorId: "alice", context: "self" } as const;

async function seeded() {
  const memory = createPostgresMemoryService(testDatabaseUrl());
  await memory.capture(scope, ["Flies United", "Prefers aisle seats", "Owns billing"], 1, by);
  const [united, aisle, billing] = await memory.facts!(scope);
  return { memory, united: united!.id, aisle: aisle!.id, billing: billing!.id };
}

const outline = async (memory: Parameters<typeof pagedNotebook>[0]) => {
  const { pages, unfiled } = await pagedNotebook(memory, scope);
  return {
    pages: pages.map(({ kind, title, summary, facts }) => ({ kind, title, summary, facts: facts.map((f) => f.text) })),
    unfiled: unfiled.map((fact) => fact.text),
  };
};

test("page changes file, reword and remove facts in one batch, and the returned undo restores the notebook", async () => {
  const { memory, united, aisle, billing } = await seeded();
  const before = await outline(memory);
  assert.deepEqual(before, { pages: [], unfiled: ["Flies United", "Prefers aisle seats", "Owns billing"] });

  const undo = await memory.changePages!(
    scope,
    [
      { type: "page", key: "new:travel", kind: "topic", title: "Travel", summary: "How Alice flies." },
      { type: "move", ids: [united, aisle], page: "new:travel" },
      { type: "edit", id: aisle, text: "Prefers window seats" },
      { type: "add", text: "Has TSA PreCheck", page: "new:travel" },
      { type: "add", text: "flies united", page: "new:travel" },
      { type: "remove", ids: [billing] },
    ],
    by,
  );
  assert.deepEqual(await outline(memory), {
    pages: [
      {
        kind: "topic",
        title: "Travel",
        summary: "How Alice flies.",
        facts: ["Flies United", "Prefers window seats", "Has TSA PreCheck"],
      },
    ],
    unfiled: [],
  });

  await memory.changePages!(scope, undo, by);
  assert.deepEqual(await outline(memory), before);
});

test("removing a page forgets its facts, and restoring it brings back only the facts removed with it", async () => {
  const { memory, united, aisle } = await seeded();
  const [created] = await memory.changePages!(
    scope,
    [
      { type: "page", key: "t", kind: "topic", title: "Travel", summary: "" },
      { type: "move", ids: [united, aisle], page: "t" },
    ],
    by,
  ).then((undo) => undo.filter((change) => change.type === "removePage"));
  assert.equal(created?.type, "removePage");
  const pageId = created!.type === "removePage" ? created!.id : "";
  await memory.delete!(scope, [aisle], by);

  const undo = await memory.changePages!(scope, [{ type: "removePage", id: pageId }], by);
  assert.deepEqual(await outline(memory), { pages: [], unfiled: ["Owns billing"] });

  await memory.changePages!(scope, undo, by);
  assert.deepEqual((await outline(memory)).pages, [
    { kind: "topic", title: "Travel", summary: "", facts: ["Flies United"] },
  ]);
});

test("a page whose fact leaves or is reworded loses its summary by any path, and undo brings both back", async () => {
  const { memory, united, aisle } = await seeded();
  await memory.changePages!(
    scope,
    [
      { type: "page", key: "t", kind: "topic", title: "Travel", summary: "How Alice flies." },
      { type: "move", ids: [united, aisle], page: "t" },
    ],
    by,
  );
  const filed = await outline(memory);
  const undo = await memory.changePages!(scope, [{ type: "remove", ids: [aisle] }], by);
  assert.deepEqual((await outline(memory)).pages, [
    { kind: "topic", title: "Travel", summary: "", facts: ["Flies United"] },
  ]);
  await memory.changePages!(scope, undo, by);
  assert.deepEqual(await outline(memory), filed);
  const pageId = (await memory.pages!(scope))[0]!.id;
  const removed = await memory.changePages!(scope, [{ type: "removePage", id: pageId }], by);
  await memory.changePages!(scope, [{ type: "restorePage", id: pageId }], by);
  assert.deepEqual(
    (await outline(memory)).pages,
    [{ kind: "topic", title: "Travel", summary: "", facts: [] }],
    "a removed page comes back without the summary of the facts it held",
  );
  await memory.changePages!(scope, [{ type: "removePage", id: pageId }, ...removed], by);
  assert.deepEqual(await outline(memory), filed);
  await memory.edit!(scope, [{ id: united, text: "Flies Delta, never United" }], by);
  assert.equal((await outline(memory)).pages[0]!.summary, "", "a reworded fact clears the summary too");
});

test("a change that cannot apply leaves the whole batch unapplied", async () => {
  const { memory, united } = await seeded();
  await memory.changePages!(scope, [{ type: "page", kind: "topic", title: "Travel", summary: "" }], by);
  const before = await outline(memory);
  await assert.rejects(
    memory.changePages!(
      scope,
      [
        { type: "edit", id: united, text: "Flies Delta" },
        { type: "page", kind: "area", title: "travel", summary: "" },
      ],
      by,
    ),
    MemoryPageRefused,
  );
  await assert.rejects(
    memory.changePages!(
      scope,
      [
        { type: "remove", ids: [united] },
        { type: "edit", id: "999999", text: "x" },
      ],
      by,
    ),
    MemoryFactsMissing,
  );
  assert.deepEqual(await outline(memory), before);
  assert.equal(typeof parsePageChanges([{ type: "move", ids: ["abc"] }]), "string");
  assert.equal(typeof parsePageChanges([{ type: "page", title: "No kind" }]), "string");
});

test("new and reworded facts are classified before they are stored", async () => {
  const base = createPostgresMemoryService(testDatabaseUrl());
  const memory = classifiedMemory(base, {
    oneShot: async (_system, input) =>
      JSON.stringify(
        (JSON.parse(input) as string[]).map((fact) => (fact.includes("salary") ? "sensitive" : "ordinary")),
      ),
  });
  await memory.capture(scope, ["Flies United", "Owns billing"], 1, by);
  const [united] = await base.facts!(scope);
  await memory.changePages!(
    scope,
    [
      { type: "add", text: "Likes tea" },
      { type: "edit", id: united!.id, text: "Flies United on a salary of 1" },
      { type: "add", text: "Her salary band is L5" },
    ],
    by,
  );
  assert.deepEqual(
    (await base.facts!(scope)).map(({ text, sensitivity }) => [text, sensitivity]),
    [
      ["Flies United on a salary of 1", "sensitive"],
      ["Owns billing", "ordinary"],
      ["Likes tea", "ordinary"],
      ["Her salary band is L5", "sensitive"],
    ],
  );
});

test("a viewer who cannot see every fact of a page gets no summary, cannot rewrite it, and never sees a fully hidden page", async () => {
  const base = createPostgresMemoryService(testDatabaseUrl());
  const elsewhere = scopeId("channel", "C-private");
  await base.capture(scope, ["Flies United", "Has a private medical note"], 1, by, {
    mode: "explicit",
    sensitivities: ["ordinary", "ordinary"],
  });
  await base.capture(scope, ["Raised in the private channel"], 1, by, {
    mode: "explicit",
    conversationScopeId: elsewhere,
    sensitivities: ["sensitive"],
  });
  await base.capture(scope, ["Second private channel fact"], 1, by, {
    mode: "explicit",
    conversationScopeId: elsewhere,
    sensitivities: ["sensitive"],
  });
  const [united, medical, leaked, second] = (await base.facts!(scope)).map((fact) => fact.id);
  const undo = await base.changePages!(
    scope,
    [
      { type: "page", key: "mixed", kind: "topic", title: "Mixed", summary: "Flights and a channel secret." },
      { type: "move", ids: [united!, leaked!], page: "mixed" },
      { type: "page", key: "hidden", kind: "topic", title: "Hidden", summary: "Only channel secrets." },
      { type: "move", ids: [second!], page: "hidden" },
      { type: "page", key: "open", kind: "topic", title: "Open", summary: "Health." },
      { type: "move", ids: [medical!], page: "open" },
    ],
    by,
  );
  const mixedId = undo.flatMap((change) => (change.type === "removePage" ? [change.id] : [])).at(-1)!;
  const view = disclosedMemory(base, {
    actor: { id: "alice", type: "internal" },
    targetScope: scope,
    nativeScopes: [scope],
    audience: [{ id: "alice", type: "internal" }],
    open: true,
  });
  assert.deepEqual(await outline(view), {
    pages: [
      { kind: "topic", title: "Mixed", summary: "", facts: ["Flies United"] },
      { kind: "topic", title: "Open", summary: "Health.", facts: ["Has a private medical note"] },
    ],
    unfiled: [],
  });
  await assert.rejects(view.changePages!(scope, [{ type: "removePage", id: mixedId }], by), MemoryDisclosureDenied);
  await assert.rejects(view.changePages!(scope, [{ type: "remove", ids: [leaked!] }], by), MemoryFactsMissing);
  const moved = await view.changePages!(scope, [{ type: "move", ids: [united!] }], by);
  assert.deepEqual(
    moved.map((change) => change.type),
    ["move"],
    "the undo handed to a partial viewer does not carry the summary they could not see",
  );
  await view.changePages!(scope, moved, by);
  await base.delete!(scope, [leaked!], by);
  assert.deepEqual(
    (await outline(view)).pages[0],
    { kind: "topic", title: "Mixed", summary: "", facts: ["Flies United"] },
    "a summary written while the page held a hidden fact is not shown once that fact is gone",
  );
  await assert.rejects(view.changePages!(scope, [{ type: "restore", ids: [leaked!] }], by), MemoryFactsMissing);
  assert.equal(
    (await base.facts!(scope)).some((fact) => fact.id === leaked),
    false,
    "a hidden fact stays forgotten",
  );
});

test("a model reply becomes page changes; the model sees only open pages, and a changed page gets a summary written from its facts", async () => {
  const { memory, united, aisle, billing } = await seeded();
  await memory.changePages!(scope, [{ type: "page", kind: "area", title: "Work", summary: "Old." }], by);
  const notebook = await pagedNotebook(memory, scope);
  type Asked = { request?: string; pages: Array<Record<string, unknown>>; unfiled?: unknown };
  const asked: Asked[] = [];
  const model = (summary: string, ...replies: unknown[]) => ({
    budget: async () => undefined,
    ask: async (_system: string, prompt: string) => {
      asked.push(JSON.parse(prompt) as Asked);
      if (!asked.at(-1)!.request) return JSON.stringify({ summaries: [{ title: "travel", summary }] });
      return `Here you go:\n${JSON.stringify(replies.shift())}`;
    },
  });
  const carryOut = async (using: ReturnType<typeof model>, request: string, filing?: typeof notebook.unfiled) => {
    asked.length = 0;
    const before = await pagedNotebook(memory, scope);
    const proposal = await proposePageChanges(using, { subject: "the person", request, notebook: before, filing });
    const undo = await memory.changePages!(scope, proposal.changes, by);
    const summaries = await pageSummaries(using, "the person", before, await pagedNotebook(memory, scope));
    return [...(await memory.changePages!(scope, summaries, by)), ...undo];
  };
  await carryOut(
    model("How Alice flies.", {
      pages: [{ title: "Billing", was: "work", summary: "Owns billing." }],
      move: [
        { page: "Travel", ids: [united, `#${aisle}`] },
        { page: "Billing", ids: [billing] },
      ],
    }),
    ORGANIZE_REQUEST,
    notebook.unfiled,
  );
  assert.deepEqual(
    asked.map((sent) => sent.pages),
    [
      [{ title: "Work", kind: "area", summary: "Old.", count: 0 }],
      [{ title: "Travel", kind: "topic", facts: ["Flies United", "Prefers aisle seats"] }],
    ],
  );
  const filed = await outline(memory);
  assert.deepEqual(filed, {
    pages: [
      { kind: "area", title: "Billing", summary: "Owns billing.", facts: ["Owns billing"] },
      { kind: "topic", title: "Travel", summary: "How Alice flies.", facts: ["Flies United", "Prefers aisle seats"] },
    ],
    unfiled: [],
  });

  const undo = await carryOut(
    model(
      "How Alice flies and clears security.",
      { open: ["travel"] },
      { add: [{ page: "Travel", text: "Has TSA PreCheck" }] },
    ),
    "I have PreCheck now",
  );
  assert.deepEqual(
    asked.map((sent) => [sent.unfiled, ...sent.pages.map((page) => page.count ?? page.facts ?? page.added)]),
    [
      [{ count: 0 }, 1, 2],
      [
        { count: 0 },
        1,
        [
          { id: united, text: "Flies United" },
          { id: aisle, text: "Prefers aisle seats" },
        ],
      ],
      [undefined, ["Has TSA PreCheck"]],
    ],
    "pages are closed until the model asks for one, and the summary request carries what was added",
  );
  assert.equal((await outline(memory)).pages[1]!.summary, "How Alice flies and clears security.");
  await memory.changePages!(scope, undo, by);
  assert.deepEqual(await outline(memory), filed);

  const request = { subject: "the person", request: "x", notebook: await pagedNotebook(memory, scope) };
  await assert.rejects(
    proposePageChanges(model("", { remove: [billing] }), request),
    PageProposalFailed,
    "a fact on a page that is not open cannot be named",
  );
  await assert.rejects(
    proposePageChanges({ budget: async () => undefined, ask: async () => "I cannot help with that." }, request),
    PageProposalFailed,
  );
});
