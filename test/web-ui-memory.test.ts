import "./support/auto-fake-sprites.ts";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";
import { personalScope } from "../src/types.ts";

const SECRET = "core-signing-secret".repeat(3);

const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "webui-mem-")) }));
type Asked = { unfiled: { facts?: Array<{ id: string }> } };
let modelReply: unknown = {};
let modelAsked: Asked[] = [];
let modelFirst: unknown[] = [];
const core = createServer(built.app, {
  ...testCore(built),
  ...browserSessionDeps,
  memoryPageModel: {
    ask: async (_system, prompt) => {
      modelAsked.push(JSON.parse(prompt) as Asked);
      const reply = modelFirst.shift() ?? modelReply;
      return typeof reply === "string" ? reply : JSON.stringify(reply);
    },
  },
  replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
  signingSecret: SECRET,
});
core.listen(0);
const corePort = (core.address() as AddressInfo).port;
const coreBase = `http://localhost:${corePort}`;

after(async () => {
  await new Promise<void>((r) => core.close(() => r()));
});

function asUser(user: string, init: RequestInit = {}): RequestInit {
  return {
    ...init,
    headers: {
      "content-type": "application/json",
      cookie: browserSessionCookie(user),
      origin: browserSessionDeps.portalUrl,
      ...init.headers,
    },
  };
}

type Facts = { facts: Array<{ id: string; text: string }> };
type Notebook = {
  editable: boolean;
  pages: Array<{ id: string; title: string; summary: string; facts: Facts["facts"] }>;
  unfiled: Facts["facts"];
  undo?: unknown[];
  explanation?: string;
  next?: string;
  undone?: boolean;
};

async function pages(user: string, path = "", body?: object): Promise<{ status: number; book: Notebook }> {
  const res = await fetch(
    `${coreBase}/api/memory/pages${path}`,
    asUser(user, body ? { method: "POST", body: JSON.stringify(body) } : {}),
  );
  return { status: res.status, book: (await res.json()) as Notebook };
}

const outline = (book: Notebook) => ({
  pages: book.pages.map((page) => [page.title, page.summary, page.facts.map((fact) => fact.text)]),
  unfiled: book.unfiled.map((fact) => fact.text),
});

test("a signed-in user lists, edits and forgets their own facts; identity is the cookie", async () => {
  const empty = await fetch(`${coreBase}/api/memory`, asUser("alice"));
  assert.equal(empty.status, 200);
  assert.deepEqual(((await empty.json()) as Facts).facts, []);

  await built.memory.capture(personalScope("alice"), ["Calls me Al", "Lives in Oakland"], Date.UTC(2026, 0, 2));
  const [al, oakland] = ((await (await fetch(`${coreBase}/api/memory`, asUser("alice"))).json()) as Facts).facts;

  const edit = await fetch(
    `${coreBase}/api/memory`,
    asUser("alice", { method: "PATCH", body: JSON.stringify({ facts: [{ id: al!.id, text: "Calls me Ally" }] }) }),
  );
  assert.equal(edit.status, 200);
  const forget = await fetch(
    `${coreBase}/api/memory`,
    asUser("alice", { method: "DELETE", body: JSON.stringify({ ids: [oakland!.id] }) }),
  );
  assert.deepEqual(
    ((await forget.json()) as Facts).facts.map((fact) => fact.text),
    ["Calls me Ally"],
  );

  const spoofed = await fetch(
    `${coreBase}/api/memory`,
    asUser("bob", {
      method: "PATCH",
      body: JSON.stringify({ principalId: "alice", facts: [{ id: al!.id, text: "bob was here" }] }),
    }),
  );
  assert.equal(spoofed.status, 403, "a browser naming another person is refused");
  assert.equal(await built.memory.read(personalScope("alice")), "- (2026-01-02) Calls me Ally");
});

test("memory routes require a signed-in principal", async () => {
  assert.equal((await fetch(`${coreBase}/api/memory`)).status, 401);
  assert.equal(
    (
      await fetch(`${coreBase}/api/memory`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids: ["1"] }),
      })
    ).status,
    401,
  );
});

test("memory pages refuse a person without hybrid_memory, whose flat memory still works", async () => {
  await built.memory.capture(personalScope("hal"), ["Prefers tea"], Date.UTC(2026, 0, 2));
  assert.equal((await pages("hal")).status, 403);
  assert.equal((await pages("hal", "", { changes: [] })).status, 403);
  assert.equal((await pages("hal", "/organize", {})).status, 403);
  const flat = (await (await fetch(`${coreBase}/api/memory`, asUser("hal"))).json()) as Facts;
  assert.deepEqual(
    flat.facts.map((fact) => fact.text),
    ["Prefers tea"],
  );
});

test("a signed-in user organizes their facts into pages, asks for a change in words, and undoes it", async () => {
  for (const who of ["dana", "bob"])
    await built.featureFlags.setEnabled("hybrid_memory", personalScope(who), true, "admin");
  await built.memory.capture(personalScope("dana"), ["Flies United", "Prefers aisle seats"], Date.UTC(2026, 0, 2));
  const { book: start } = await pages("dana");
  assert.deepEqual(outline(start), { pages: [], unfiled: ["Flies United", "Prefers aisle seats"] });

  modelReply = {
    explanation: "Filed both under Travel.",
    pages: [{ title: "Travel", kind: "topic", summary: "How Dana flies." }],
    move: [{ page: "Travel", ids: start.unfiled.map((fact) => fact.id) }],
  };
  const organized = await pages("dana", "/organize", {});
  assert.equal(organized.status, 200);
  assert.deepEqual(outline(organized.book), {
    pages: [["Travel", "How Dana flies.", ["Flies United", "Prefers aisle seats"]]],
    unfiled: [],
  });

  modelReply = {
    explanation: "Added the seat note.",
    pages: [{ title: "Travel", summary: "How Dana flies and clears security." }],
    add: [{ page: "Travel", text: "Has TSA PreCheck" }],
  };
  const travel = organized.book.pages[0]!;
  const asked = await pages("dana", "/instruct", { instruction: "I have PreCheck now", pageId: travel.id });
  assert.equal(asked.book.explanation, "Added the seat note.");
  assert.deepEqual(asked.book.pages[0]!.facts.map((fact) => fact.text).slice(-1), ["Has TSA PreCheck"]);
  assert.equal(asked.book.pages[0]!.summary, "How Dana flies and clears security.");

  modelReply = "I would rather chat.";
  const failed = await pages("dana", "/instruct", { instruction: "what is the weather?" });
  assert.equal(failed.status, 502);
  modelReply = { explanation: "That is a question, not a change." };
  const unchanged = await pages("dana", "/instruct", { instruction: "what is the weather?" });
  assert.deepEqual([unchanged.book.undo, unchanged.book.explanation], [[], "That is a question, not a change."]);

  modelReply = { undo: true };
  const undone = await pages("dana", "/instruct", {
    instruction: "undo that",
    undo: asked.book.undo,
    last: "Added the seat note.",
  });
  assert.deepEqual(
    [undone.book.undone, outline(undone.book)],
    [true, outline(organized.book)],
    "typing undo in the bar undoes the change whose undo the bar holds",
  );
  assert.equal((await pages("dana", "/instruct", { instruction: "undo" })).book.undone, undefined);

  modelReply = {
    explanation: "Moved everything to Trips.",
    pages: [{ title: "Trips", kind: "topic", summary: "How Dana travels." }],
    add: [
      { page: "Trips", text: "Likes window seats" },
      { page: "Trips", text: "Books early" },
    ],
    move: [{ page: "Trips", ids: travel.facts.map((fact) => fact.id) }],
    remove_pages: ["Travel"],
  };
  const merged = await pages("dana", "/instruct", { instruction: "Merge Travel into Trips", pageId: travel.id });
  assert.deepEqual(
    merged.book.pages.map((page) => [page.title, page.facts.length]),
    [["Trips", 4]],
    "one reply can name its new page more than once and merge another page into it",
  );
  const unmerged = await pages("dana", "", { changes: merged.book.undo });
  assert.deepEqual(outline(unmerged.book), outline(organized.book), "and its undo makes the merged page again");
  const spoofed = await pages("bob", "", { principalId: "dana", changes: [{ type: "removePage", id: travel.id }] });
  assert.equal(spoofed.status, 403, "a browser naming another person is refused");
});

test("Organize works through a large backlog a pass at a time, each pass starting after the last fact examined", async () => {
  await built.featureFlags.setEnabled("hybrid_memory", personalScope("ivy"), true, "admin");
  const long = (word: string) => `${word} `.repeat(5000).trim();
  await built.memory.capture(personalScope("ivy"), [long("alpha"), long("beta"), long("gamma")], Date.UTC(2026, 0, 2));
  modelAsked = [];
  modelReply = { explanation: "None of these fit a page." };
  const filed: string[] = [];
  let pass = await pages("ivy", "/organize", {});
  for (;;) {
    const shown = modelAsked.at(-1)!.unfiled.facts!.map((fact) => fact.id);
    filed.push(...shown);
    assert.equal(shown.length, 1, "a fact as long as the model's budget fills a pass");
    if (!pass.book.next) break;
    assert.equal(pass.book.next, shown[0]);
    pass = await pages("ivy", "/organize", { after: pass.book.next });
  }
  assert.equal(new Set(filed).size, 3, "a pass that files nothing does not hide the facts after it");
  modelAsked = [];
  modelFirst = [{ open: ["unfiled"] }];
  modelReply = { explanation: "Nothing here to forget." };
  const read = await pages("ivy", "/instruct", { instruction: "Forget delta", pageId: "unfiled" });
  assert.deepEqual(
    [read.book.explanation, modelAsked.map((sent) => sent.unfiled.facts?.length)],
    ["Nothing here to forget.", [undefined, 3]],
    "an open list longer than a pass is not sent up front, and is shown whole when the model asks for it",
  );
  assert.equal((await pages("ivy", "/organize", { after: "soon" })).status, 400);
});

test("a bot's memory is shown to everyone who can use the bot and changed only by those who can edit it", async () => {
  for (const who of ["erin", "frank", "gus"])
    await built.featureFlags.setEnabled("hybrid_memory", personalScope(who), true, "admin");
  const created = await built.app.personas!.create("erin", { name: "Deployer" });
  assert.equal(created.status, "ok");
  const bot = created.status === "ok" ? created.value.id : "";
  await built.app.personas!.setAccess("erin", bot, [
    { scopeId: personalScope("erin"), role: "owner" },
    { scopeId: personalScope("frank"), role: "read" },
  ]);
  const scope = `persona:${bot}`;
  const written = await pages("erin", "", {
    scope,
    changes: [
      { type: "page", key: "p", kind: "area", title: "Deploys", summary: "How deploys go out." },
      { type: "add", text: "Deploys go through the merge queue", page: "p" },
    ],
  });
  assert.equal(written.status, 200);
  const read = await pages("frank", `?scope=${encodeURIComponent(scope)}`);
  assert.equal(read.book.editable, false);
  assert.deepEqual(outline(read.book), {
    pages: [["Deploys", "How deploys go out.", ["Deploys go through the merge queue"]]],
    unfiled: [],
  });
  const refused = await pages("frank", "", { scope, changes: [{ type: "removePage", id: read.book.pages[0]!.id }] });
  assert.equal(refused.status, 403);
  assert.equal((await pages("gus", `?scope=${encodeURIComponent(scope)}`)).status, 404);
  assert.deepEqual(outline((await pages("erin")).book), { pages: [], unfiled: [] });
});
