import { test } from "node:test";
import assert from "node:assert/strict";
import { classifiedMemory } from "../src/memory/classification.ts";
import { disclosedMemory } from "../src/memory/disclosure.ts";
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
  await memory.changePages!(
    scope,
    [
      { type: "page", key: "t", kind: "topic", title: "Travel", summary: "" },
      { type: "move", ids: [united, aisle], page: "t" },
    ],
    by,
  );
  const pageId = (await memory.pages!(scope))[0]!.id;
  await memory.delete!(scope, [aisle], by);

  const undo = await memory.changePages!(scope, [{ type: "removePage", id: pageId }], by);
  assert.deepEqual(await outline(memory), { pages: [], unfiled: ["Owns billing"] });

  await memory.changePages!(scope, undo, by);
  assert.deepEqual((await outline(memory)).pages, [
    { kind: "topic", title: "Travel", summary: "", facts: ["Flies United"] },
  ]);
});

test("a page asked for by name is kept while empty; an emptied page stays unless a fact that left it was hidden from some reader", async () => {
  const { memory, united } = await seeded();
  const shown = async () => (await outline(memory)).pages.map((page) => [page.title, page.summary, page.facts.length]);
  const reading = { type: "page" as const, key: "r", kind: "topic" as const, title: "Reading", summary: "Books." };
  await memory.changePages!(scope, await memory.changePages!(scope, [reading], by), by);
  assert.deepEqual(await shown(), [], "undoing the request removes the empty page");
  await memory.changePages!(scope, [reading], by);
  assert.deepEqual(await shown(), [["Reading", "", 0]], "the summary sent for a page with no facts is not stored");
  const first = await memory.changePages!(
    scope,
    [{ type: "move", ids: [united], page: (await memory.pages!(scope))[0]!.id }],
    by,
  );
  await memory.changePages!(scope, first, by);
  assert.deepEqual(await shown(), [["Reading", "", 0]], "undoing its first fact leaves the page empty, as it was");
  const id = (await memory.pages!(scope))[0]!.id;
  const flies = { type: "page" as const, id, summary: "How Dana flies." };
  await memory.changePages!(scope, [{ type: "move", ids: [united], page: id }, flies], by);
  const emptied = await memory.changePages!(
    scope,
    [
      { type: "move", ids: [united] },
      { ...flies, summary: "Flights." },
    ],
    by,
  );
  assert.deepEqual(await shown(), [["Reading", "", 0]], "nor is a summary sent with the change that empties a page");
  await memory.changePages!(scope, emptied, by);
  assert.deepEqual(await shown(), [["Reading", "How Dana flies.", 1]], "undo files the fact again under its summary");
  await memory.delete!(scope, [united], by);
  assert.deepEqual(await shown(), [["Reading", "", 0]], "its last fact was one every reader could read, so it stays");
  await memory.capture(scope, ["Said in a channel"], 2, by, {
    mode: "explicit",
    conversationScopeId: scopeId("channel", "C-private"),
  });
  const said = (await memory.facts!(scope)).at(-1)!.id;
  const channel = { type: "page" as const, key: "c", kind: "topic" as const, title: "Channel", summary: "" };
  await memory.changePages!(scope, [channel, { type: "move", ids: [said], page: "c" }], by);
  assert.deepEqual(
    (await pagedNotebook(memory, scope)).pages.map((page) => [page.title, page.deletedWhenEmptied]),
    [
      ["Reading", undefined],
      ["Channel", true],
    ],
    "the page holding a fact some reader may not see is marked",
  );
  await memory.delete!(scope, [said], by);
  assert.deepEqual(
    (await shown()).map(([title]) => title),
    ["Reading"],
    "a page is deleted with its last fact when some reader could not read that fact",
  );
});

test("a page whose facts change loses its summary unless the change gives it one, by any path, and undo brings it back", async () => {
  const { memory, united, aisle, billing } = await seeded();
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
  const first = (await memory.pages!(scope))[0]!.id;
  const removed = await memory.changePages!(scope, [{ type: "removePage", id: first }], by);
  await memory.changePages!(scope, removed, by);
  assert.deepEqual(await outline(memory), filed, "undoing a deleted page makes it again with its facts and summary");
  const emptied = await memory.changePages!(scope, [{ type: "remove", ids: [united, aisle] }], by);
  assert.deepEqual(
    (await outline(memory)).pages,
    [{ kind: "topic", title: "Travel", summary: "", facts: [] }],
    "an emptied page stays, without a summary",
  );
  await memory.changePages!(scope, emptied, by);
  assert.deepEqual(await outline(memory), filed);
  const pageId = (await memory.pages!(scope))[0]!.id;
  const added = await memory.changePages!(scope, [{ type: "add", text: "Has TSA PreCheck", page: pageId }], by);
  assert.equal((await outline(memory)).pages[0]!.summary, "", "a fact added without a new summary clears it");
  await memory.changePages!(scope, added, by);
  assert.deepEqual(await outline(memory), filed);
  const reworded = await memory.changePages!(
    scope,
    [
      { type: "edit", id: united, text: "Flies Delta" },
      { type: "page", id: pageId, summary: "How Alice flies." },
    ],
    by,
  );
  await memory.changePages!(scope, reworded, by);
  assert.deepEqual(await outline(memory), filed, "undoing a reword that kept the summary keeps it");
  const stale = await memory.changePages!(
    scope,
    [
      { type: "move", ids: [billing], page: pageId },
      { type: "page", id: pageId, summary: "Flights and billing." },
    ],
    by,
  );
  await memory.edit!(scope, [{ id: united, text: "Flies Delta, never United" }], by);
  assert.equal((await outline(memory)).pages[0]!.summary, "", "a reworded fact clears the summary too");
  await memory.changePages!(scope, parsePageChanges(JSON.parse(JSON.stringify(stale))) as typeof stale, by);
  assert.deepEqual(
    (await outline(memory)).pages[0],
    { kind: "topic", title: "Travel", summary: "", facts: ["Flies Delta, never United", "Prefers aisle seats"] },
    "an undo puts a summary back only on the facts it was written over, and one was reworded since",
  );
  await memory.delete!(scope, [united, aisle], by);
  assert.deepEqual(
    (await outline(memory)).pages,
    [{ kind: "topic", title: "Travel", summary: "", facts: [] }],
    "and forgetting its last fact from the flat list leaves the page empty",
  );
});

test("a change that cannot apply leaves the whole batch unapplied", async () => {
  const { memory, united, aisle } = await seeded();
  await memory.changePages!(
    scope,
    [
      { type: "page", key: "t", kind: "topic", title: "Travel", summary: "" },
      { type: "move", ids: [aisle], page: "t" },
    ],
    by,
  );
  const before = await outline(memory);
  await assert.rejects(
    memory.changePages!(
      scope,
      [
        { type: "edit", id: united, text: "Flies Delta" },
        { type: "page", key: "again", kind: "area", title: "travel", summary: "" },
        { type: "move", ids: [united], page: "again" },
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
  await assert.rejects(
    memory.changePages!(scope, [{ type: "page", key: "u", kind: "topic", title: "Unfiled", summary: "" }], by),
    MemoryPageRefused,
    "the name requests use for the unfiled list cannot be a page title",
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

test("a viewer who cannot see every fact of a page gets no summary, changes only what they see, and never sees a fully hidden page", async () => {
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
  await base.changePages!(
    scope,
    [
      { type: "page", key: "mixed", kind: "topic", title: "Mixed", summary: "Flights and a channel secret." },
      { type: "move", ids: [united!, leaked!], page: "mixed" },
      { type: "page", key: "hidden", kind: "topic", title: "Hidden", summary: "Only channel secrets." },
      { type: "move", ids: [second!], page: "hidden" },
      { type: "page", key: "open", kind: "topic", title: "Open", summary: "Health." },
      { type: "move", ids: [medical!], page: "open" },
      { type: "page", key: "bare", kind: "topic", title: "Bare", summary: "Where the channel secret goes." },
    ],
    by,
  );
  const mixedId = (await base.pages!(scope)).find((page) => page.title === "Mixed")!.id;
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
      { kind: "topic", title: "Bare", summary: "", facts: [] },
    ],
    unfiled: [],
  });
  assert.equal(
    (await base.pages!(scope)).find((page) => page.title === "Bare")!.summary,
    "",
    "an empty page is stored without the summary sent for it, so one written from facts a reader cannot see never reaches them",
  );
  assert.deepEqual(
    (await pagedNotebook(view, scope)).pages.map((page) => [page.title, page.deletedWhenEmptied]),
    [
      ["Mixed", true],
      ["Open", undefined],
      ["Bare", undefined],
    ],
    "a partly hidden page is marked for the viewer though the fact they see is the notebook's own",
  );
  await assert.rejects(view.changePages!(scope, [{ type: "remove", ids: [leaked!] }], by), MemoryFactsMissing);
  const echoed = await view.changePages!(
    scope,
    [{ type: "add", text: "Second private channel fact", page: mixedId }],
    by,
  );
  assert.deepEqual(
    [echoed.map((change) => change.type), (await outline(base)).pages.find((page) => page.title === "Hidden")!.facts],
    [["remove"], ["Second private channel fact"]],
    "adding the text of a hidden fact makes a new fact and leaves the hidden one where it is",
  );
  await view.changePages!(scope, echoed, by);
  const deleted = await view.changePages!(
    scope,
    [
      { type: "page", id: mixedId, title: "Trips", summary: "Mine now." },
      { type: "removePage", id: mixedId },
    ],
    by,
  );
  assert.deepEqual(
    (await outline(base)).pages[0],
    { kind: "topic", title: "Trips", summary: "", facts: ["Raised in the private channel"] },
    "deleting a partly visible page removes the facts the viewer sees; the summary is theirs neither to set nor to keep",
  );
  assert.deepEqual(
    deleted.map((change) => [change.type, "summary" in change]),
    [
      ["restore", false],
      ["move", false],
      ["page", false],
    ],
    "the undo handed to a partial viewer carries no summary",
  );
  await view.changePages!(scope, deleted, by);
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
  const hiddenId = (await base.pages!(scope)).find((page) => page.title === "Hidden")!.id;
  await assert.rejects(
    view.changePages!(scope, [{ type: "move", ids: [united!], page: hiddenId }], by),
    MemoryPageRefused,
    "a page none of whose facts the viewer sees cannot be filed onto, which would list it",
  );
  await base.delete!(scope, [second!], by);
  assert.equal(
    (await base.pages!(scope)).some((page) => page.title === "Hidden"),
    false,
    "and it is deleted with its last fact",
  );
  const made = await view.changePages!(
    scope,
    [
      { type: "page", key: "h", kind: "topic", title: "hidden", summary: "" },
      { type: "move", ids: [united!], page: "h" },
    ],
    by,
  );
  assert.deepEqual(
    (await outline(view)).pages.map((page) => [page.title, page.facts]),
    [
      ["Mixed", []],
      ["Open", ["Has a private medical note"]],
      ["Bare", []],
      ["hidden", ["Flies United"]],
    ],
    "a deleted page's title can be taken again, and a page emptied of a fact everyone can read stays",
  );
  await view.changePages!(scope, made, by);
  assert.deepEqual(
    (await outline(view)).pages.map((page) => [page.title, page.facts]),
    [
      ["Mixed", ["Flies United"]],
      ["Open", ["Has a private medical note"]],
      ["Bare", []],
    ],
    "undo files the fact back on the page it left and removes the page it made",
  );
});

test("a model reply becomes page changes; the model sees only open pages and asks for the ones it needs", async () => {
  const { memory, united, aisle, billing } = await seeded();
  await memory.changePages!(
    scope,
    [
      { type: "page", key: "w", kind: "area", title: "Work", summary: "Old." },
      { type: "move", ids: [billing], page: "w" },
    ],
    by,
  );
  type Asked = {
    pages: Array<Record<string, unknown>>;
    unfiled: { count: number; facts?: unknown[] };
  };
  const asked: Asked[] = [];
  const model = (...replies: unknown[]) => ({
    ask: async (_system: string, prompt: string) => {
      asked.push(JSON.parse(prompt) as Asked);
      return `Here you go:\n${JSON.stringify(replies.shift())}`;
    },
  });
  const carryOut = async (using: ReturnType<typeof model>, request: string, organize = false) => {
    asked.length = 0;
    const notebook = await pagedNotebook(memory, scope);
    const filing = organize ? { filing: notebook.unfiled } : {};
    const proposal = await proposePageChanges(using, { subject: "the person", request, notebook, ...filing });
    return memory.changePages!(scope, proposal.changes, by);
  };
  await carryOut(
    model({
      pages: [
        { title: "Billing", was: "work", summary: "Owns billing." },
        { title: "Travel", kind: "topic", summary: "How Alice flies." },
        { title: "Spare", kind: "topic", summary: "Filed nothing here." },
      ],
      move: [{ page: "Travel", ids: [united, `#${aisle}`] }],
    }),
    ORGANIZE_REQUEST,
    true,
  );
  assert.deepEqual(asked[0]!.pages, [{ title: "Work", kind: "area", summary: "Old.", count: 1 }]);
  assert.equal(asked[0]!.unfiled.facts?.length, 2);
  const filed = await outline(memory);
  assert.deepEqual(filed, {
    pages: [
      { kind: "area", title: "Billing", summary: "Owns billing.", facts: ["Owns billing"] },
      { kind: "topic", title: "Travel", summary: "How Alice flies.", facts: ["Flies United", "Prefers aisle seats"] },
    ],
    unfiled: [],
  });

  await memory.capture(scope, ["Likes tea", "Reads the news"], 2, by);
  const undo = await carryOut(
    model(
      { open: ["travel", "unfiled"] },
      {
        pages: [{ title: "Travel", summary: "How Alice flies and clears security." }],
        add: [{ page: "Travel", text: "Has TSA PreCheck" }],
      },
    ),
    "I have PreCheck now, like before",
  );
  assert.deepEqual(
    asked.map((sent) => [
      sent.unfiled.facts?.length ?? sent.unfiled.count,
      ...sent.pages.map((page) => page.facts ?? page.count),
    ]),
    [
      [2, 1, 2],
      [
        2,
        1,
        [
          { id: united, text: "Flies United" },
          { id: aisle, text: "Prefers aisle seats" },
        ],
      ],
    ],
    "pages are closed until the model asks for one, and a page it asks for is shown whole",
  );
  assert.equal((await outline(memory)).pages[1]!.summary, "How Alice flies and clears security.");
  await memory.changePages!(scope, undo, by);
  assert.deepEqual((await outline(memory)).pages, filed.pages);

  const request = { subject: "the person", request: "x", notebook: await pagedNotebook(memory, scope) };
  await assert.rejects(
    proposePageChanges(model({ remove: [billing] }), request),
    PageProposalFailed,
    "a fact on a page that is not open cannot be named",
  );
  await assert.rejects(
    proposePageChanges(model({ add: [{ page: "Travel" }] }), request),
    (error: unknown) => error instanceof PageProposalFailed && error.sent === "undefined",
    "a reply that leaves a field out is unusable, and what it sent is still text",
  );
  await assert.rejects(
    proposePageChanges({ ask: async () => "I cannot help with that." }, request),
    (error: unknown) =>
      error instanceof PageProposalFailed && error.sent === "I cannot help with that." && !Object.keys(error).length,
    "what the model sent is kept on the error, outside the fields an error reporter serializes",
  );
  await assert.rejects(
    proposePageChanges(model({ open: ["Nowhere"] }), request),
    PageProposalFailed,
    "a reply that only asks for a page it cannot be shown is not an answer",
  );
  let refuse = (_reply: unknown): string | undefined => undefined;
  const capture = {
    ask: async (_system: string, _prompt: string, refusal: typeof refuse) => ((refuse = refusal), "{}"),
  };
  await proposePageChanges(capture, { ...request, viewing: request.notebook.pages[1]!.id });
  const summary = "Loose thoughts.";
  assert.deepEqual(
    [
      { pages: [{ title: "Ideas", kind: "topic", summary }] },
      { pages: [{ title: "Travel", summary }], move: [{ ids: [united, aisle] }] },
      { pages: [{ title: "Travel", summary }], move: [{ ids: [united] }] },
      { pages: [{ title: "Ideas", kind: "topic", summary }], add: [{ page: "Ideas", text: "Likes tea" }] },
      { pages: [{ title: "Ideas", kind: "topic", summary }], remove: [billing] },
    ].map((reply) => refuse(reply)?.split(" will hold no facts")[0]),
    ['The page "Ideas"', 'The page "Travel"', undefined, undefined, undefined],
    "a summary for a page that will hold no facts is refused while the model can still answer; an unusable reply is not",
  );
  const before = await outline(memory);
  const replace = { pages: [{ title: "Travel" }], remove_pages: ["Travel"] };
  assert.deepEqual(
    [replace, replace].map((reply) => refuse(reply)?.split(" and also")[0]),
    ['This reply removes the page "Travel"', undefined],
    "a reply that removes a page and lists its title is refused once, in case the listing was not asked for",
  );
  const replaced = await carryOut(model(replace), "x");
  assert.deepEqual(
    (await outline(memory)).pages.at(-1),
    { kind: "topic", title: "Travel", summary: "", facts: [] },
    "a reply that removes a page and names its title leaves a new, empty page of that title",
  );
  await memory.changePages!(scope, replaced, by);
  assert.deepEqual(await outline(memory), before, "and its undo puts the old page back with its facts and summary");
  await memory.capture(scope, ["Said in a channel"], 2, by, {
    mode: "explicit",
    conversationScopeId: scopeId("channel", "C-private"),
  });
  const said = (await memory.facts!(scope)).at(-1)!.id;
  const channel = { title: "Channel", kind: "topic" };
  await carryOut(model({ open: ["unfiled"] }, { pages: [channel], move: [{ page: "Channel", ids: [said] }] }), "x");
  const marked = await pagedNotebook(memory, scope);
  await proposePageChanges(capture, { ...request, notebook: marked, viewing: marked.pages.at(-1)!.id });
  const listing = { pages: [channel], remove: [said] };
  assert.deepEqual(
    [listing, { pages: [channel], remove_pages: ["Channel"] }, { remove: [said] }].map(
      (reply) => refuse(reply)?.split(" is marked")[0],
    ),
    ['The page "Channel"', undefined, undefined],
    "a page that is deleted with its last fact cannot be kept by listing it; told so, the reply may replace it",
  );
  const partial = marked.pages.map((page) => ({ ...page, veiled: true, deletedWhenEmptied: true as const }));
  await proposePageChanges(capture, { ...request, notebook: { ...marked, pages: partial } });
  assert.equal(
    refuse(replace)?.startsWith("This reply removes every fact this person may see"),
    true,
    "a page that keeps facts the person may not see is not replaced: its title stays taken",
  );
  const swapped = await carryOut(model({ open: ["Channel"] }, { ...listing, remove_pages: ["Channel"] }), "x");
  const titled = async () => (await pagedNotebook(memory, scope)).pages.map((page) => [page.title, page.facts.length]);
  assert.deepEqual((await titled()).at(-1), ["Channel", 0], "removing it too replaces it with an empty page");
  await memory.changePages!(scope, swapped, by);
  assert.deepEqual((await titled()).at(-1), ["Channel", 1], "and that undo brings back the page and its fact");
  await carryOut(model({ open: ["Channel"] }, listing), "x");
  assert.deepEqual(
    (await titled()).map(([title]) => title),
    before.pages.map((page) => page.title),
    "and a reply that only lists it makes no page",
  );
});
