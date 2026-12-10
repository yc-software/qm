import { test } from "node:test";
import assert from "node:assert/strict";
import { classifiedMemory } from "../src/memory/classification.ts";
import { disclosedMemory, MemoryDisclosureDenied } from "../src/memory/disclosure.ts";
import { MemoryFactsMissing, MemoryPageRefused } from "../src/memory/facts.ts";
import { ORGANIZE_REQUEST, PageProposalFailed, proposePageChanges } from "../src/memory/page-proposal.ts";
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

test("a page that loses a fact loses its summary by any path, and undo brings both back", async () => {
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
  await memory.delete!(scope, [united], by);
  assert.equal((await outline(memory)).pages[0]!.summary, "");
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
  await view.changePages!(scope, [{ type: "edit", id: united!, text: "Flies Delta" }], by);
  assert.equal((await outline(view)).pages[0]!.facts[0], "Flies Delta");
  await base.delete!(scope, [leaked!], by);
  assert.deepEqual(
    (await outline(view)).pages[0],
    { kind: "topic", title: "Mixed", summary: "", facts: ["Flies Delta"] },
    "a summary written while the page held a hidden fact is not shown once that fact is gone",
  );
});

test("a model reply becomes page changes, and a page whose facts change gets a summary written from them", async () => {
  const { memory, united, aisle, billing } = await seeded();
  await memory.changePages!(scope, [{ type: "page", kind: "area", title: "Work", summary: "Old." }], by);
  const notebook = await pagedNotebook(memory, scope);
  let asked: Array<{ request?: string; pages: unknown[]; unfiled?: unknown[] }> = [];
  const model = (body: unknown, summary?: string) => async (_system: string, prompt: string) => {
    asked.push(JSON.parse(prompt) as (typeof asked)[number]);
    if (asked.at(-1)!.request) return `Here you go:\n${JSON.stringify(body)}`;
    return JSON.stringify({ summaries: [{ title: "travel", summary }] });
  };
  const proposal = await proposePageChanges(
    model(
      {
        explanation: "Filed everything.",
        pages: [{ title: "Billing", was: "work", summary: "Owns billing." }],
        move: [
          { page: "Travel", ids: [united, `#${aisle}`] },
          { page: "Billing", ids: [billing] },
        ],
      },
      "How Alice flies.",
    ),
    { subject: "the person", request: ORGANIZE_REQUEST, notebook },
  );
  assert.equal(asked[0]!.unfiled?.length, 3);
  assert.deepEqual(asked[1]!.pages, [
    { title: "Travel", kind: "topic", facts: ["Flies United", "Prefers aisle seats"] },
  ]);
  assert.equal(proposal.explanation, "Filed everything.");
  await memory.changePages!(scope, proposal.changes, by);
  const filed = await outline(memory);
  assert.deepEqual(filed, {
    pages: [
      { kind: "area", title: "Billing", summary: "Owns billing.", facts: ["Owns billing"] },
      { kind: "topic", title: "Travel", summary: "How Alice flies.", facts: ["Flies United", "Prefers aisle seats"] },
    ],
    unfiled: [],
  });

  await memory.capture(scope, ["Has TSA PreCheck"], 2, by);
  const later = await pagedNotebook(memory, scope);
  asked = [];
  const organized = await proposePageChanges(
    model({ move: [{ page: "Travel", ids: [later.unfiled[0]!.id] }] }, "How Alice flies and clears security."),
    { subject: "the person", request: ORGANIZE_REQUEST, notebook: later, filing: later.unfiled },
  );
  assert.deepEqual(
    asked[0]!.pages.map((page) => (page as { facts: unknown[] }).facts),
    [[], []],
  );
  assert.deepEqual(asked[1]!.pages, [
    { title: "Travel", kind: "topic", summary: "How Alice flies.", added: ["Has TSA PreCheck"] },
  ]);
  const undo = await memory.changePages!(scope, organized.changes, by);
  assert.equal((await outline(memory)).pages[1]!.summary, "How Alice flies and clears security.");
  await memory.changePages!(scope, undo, by);
  assert.deepEqual(await outline(memory), { ...filed, unfiled: ["Has TSA PreCheck"] });

  const request = { subject: "the person", request: "x", notebook };
  await assert.rejects(
    proposePageChanges(model({ explanation: "x", remove: ["424242"] }), request),
    PageProposalFailed,
  );
  await assert.rejects(
    proposePageChanges(model({ move: [{ page: "Work", ids: [united] }] }, ""), request),
    PageProposalFailed,
    "a changed page left without a summary fails the proposal",
  );
  await assert.rejects(
    proposePageChanges(async () => "I cannot help with that.", request),
    PageProposalFailed,
  );
});
