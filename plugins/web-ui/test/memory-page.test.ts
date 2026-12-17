import assert from "node:assert/strict";
import test, { after } from "node:test";
import { browserEnv } from "./browser-env.ts";

const BOT = "95610d81-0000-4000-8000-000000000001";
const HELPER = "40249268-0000-4000-8000-000000000002";
const GREETER = "7f3c1d2e-0000-4000-8000-000000000003";
const own = { scopeId: "personal:tester", canEdit: true, updatedAt: 3 };
const notebookOf = (id: string, name: string, canEdit = true) => ({
  scopeId: `persona:${id}`,
  bot: { id, name },
  canEdit,
});
let notebooks: object[] = [
  own,
  notebookOf(BOT, "Onboarder"),
  notebookOf(HELPER, "Payroll Helper", false),
  notebookOf(GREETER, "Greeter"),
];

const page = (slug: string, name: string, description: string, body: string, links: string[] = []) => ({
  slug,
  name,
  description,
  type: "project",
  body,
  version: 3,
  updatedAt: 1,
  updatedBy: "ana@example.com",
  links,
});
type Stored = ReturnType<typeof page>;
const RULES =
  "## Why\n\nCalls ran late.\n\n- Offer mornings\n- Ask first\n\nSee [[badges]], [[badges|the desk]] and [[nope]]. Write `[[badges]]` to link.";
const books: Record<string, { writable: boolean; pages: Stored[] }> = {
  [`persona:${BOT}`]: {
    writable: true,
    pages: [
      page("scheduling-rules", "Scheduling rules", "When calls may be booked", RULES, ["badges", "nope"]),
      page("badges", "Badges", "Where to get one", "Front desk, **floor 1**."),
    ],
  },
  [`persona:${HELPER}`]: { writable: false, pages: [page("payday", "Payday", "When people are paid", "The 15th.")] },
};
const writes: Array<[string, string, unknown]> = [];
let rival: Stored | null = null;

const { vite, close } = await browserEnv({
  dom: { url: "http://localhost/memory" },
  fetch: (input, init) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const sent = init?.body ? JSON.parse(String(init.body)) : undefined;
    const reply = (data: unknown, status = 200) => Promise.resolve(Response.json(data, { status }));
    if (url.pathname === "/api/memory/notebooks") return reply({ notebooks });
    if (url.pathname === "/api/memory")
      return reply({ facts: [{ id: "f1", text: "Prefers terse replies", createdAt: 1 }] });
    if (!url.pathname.startsWith("/api/memory/pages")) return reply({});
    const book = books[url.searchParams.get("scope") ?? ""];
    if (!book) return reply({ error: "not_found" }, 404);
    const slug = url.pathname.split("/")[4] ?? "";
    const at = book.pages.findIndex((stored) => stored.slug === slug);
    if (method !== "GET") writes.push([method, slug, sent ?? url.searchParams.get("ifVersion")]);
    if (method === "POST") {
      const made = { ...page(sent.name.toLowerCase(), sent.name, sent.description, sent.body), version: 1 };
      book.pages.unshift(made);
      return reply({ page: made }, 201);
    }
    if (method === "PUT") {
      if (rival) book.pages[at] = rival;
      const current = book.pages[at]!;
      rival = null;
      if (sent.ifVersion !== current.version) return reply({ error: "changed", current }, 409);
      const { ifVersion, ...draft } = sent;
      book.pages[at] = { ...current, ...draft, version: ifVersion + 1 };
      return reply({ page: book.pages[at] });
    }
    if (method === "DELETE") {
      book.pages.splice(at, 1);
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (!slug)
      return reply({
        index: book.pages.map((stored) => `- [${stored.name}](${stored.slug}.md) — ${stored.description}`).join("\n"),
        omitted: 0,
        pages: book.pages.map(({ body: _body, ...summary }) => summary),
        writable: book.writable,
      });
    if (at < 0) return reply({ error: "not_found" }, 404);
    if (url.searchParams.get("version"))
      return reply({ page: { ...book.pages[at], version: 1, body: "First draft." } });
    return reply({
      page: book.pages[at],
      linkedFrom: slug === "badges" ? ["scheduling-rules"] : [],
      revisions: [
        { version: book.pages[at]!.version, at: 2, by: "ana@example.com", op: "edit", source: "web" },
        { version: 1, at: 1, by: "ana@example.com", op: "create", source: "extract" },
      ],
    });
  },
});
after(close);

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function open(item: string | null, linked = "") {
  document.body.innerHTML = '<div id="app"></div><main></main>';
  const main = document.querySelector("main")!;
  const { appState } = await vite.ssrLoadModule("/src/shell.ts");
  const memory = await vite.ssrLoadModule("/src/memory.ts");
  appState.currentView = "memory";
  appState.mainEl = main;
  appState.me = { user: "tester", personalScope: "personal:tester", org: "test" };
  memory.resetMemoryState();
  history.replaceState(null, "", `/memory${item ? `/${item}` : ""}${linked}`);
  if (item) memory.openNotebookById(item);
  await memory.renderMemory();
  await settle();
  return main;
}

const texts = (root: Element, selector: string) =>
  [...root.querySelectorAll(selector)].map((el) => el.textContent?.trim());
const button = (root: Element, label: string) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find((each) => each.textContent?.trim() === label)!;
const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  field.value = value;
  field.dispatchEvent(new Event("input"));
};

test("a Bot's notebook lists its pages under the index, and a page opens as the Markdown it was written in", async () => {
  const main = await open(null);
  assert.deepEqual(texts(main, ".list-row-title"), ["Your memory", "Onboarder", "Payroll Helper", "Greeter"]);
  assert.doesNotMatch(main.textContent ?? "", /persona:|95610d81/);

  [...main.querySelectorAll<HTMLAnchorElement>(".list-row")][1]!.click();
  await settle();
  assert.equal(location.pathname, `/memory/${BOT}`);
  assert.deepEqual(texts(main, ".list-row-title"), ["Index", "Scheduling rules", "Badges"]);
  assert.deepEqual(texts(main, ".memory-page-about").slice(1), ["When calls may be booked", "Where to get one"]);

  main.querySelector<HTMLAnchorElement>(".list-row")!.click();
  await settle();
  assert.equal(location.search, "?page=MEMORY.md");
  assert.deepEqual(texts(main, ".skill-sheet li"), [
    "Scheduling rules — When calls may be booked",
    "Badges — Where to get one",
  ]);
  main.querySelector<HTMLAnchorElement>(".skill-sheet li a")!.click();
  await settle();
  assert.equal(location.search, "?page=scheduling-rules");
  assert.equal(main.querySelector("h1")!.textContent, "Scheduling rules");
  assert.equal(main.querySelector(".skill-doc-lede")!.textContent, "When calls may be booked");
  assert.equal(main.querySelector(".skill-sheet h2")!.textContent, "Why");
  assert.deepEqual(texts(main, ".skill-sheet li"), ["Offer mornings", "Ask first"]);
  assert.deepEqual(texts(main, ".skill-sheet p a"), ["Badges", "the desk"]);
  assert.match(
    main.querySelector(".skill-sheet")!.textContent ?? "",
    /and \[\[nope\]\]\. Write \[\[badges\]\] to link\./,
  );
  assert.match(main.querySelector(".skill-facts")!.textContent ?? "", /nope\.md isn't a page here/);

  main.querySelector<HTMLAnchorElement>(".skill-sheet p a")!.click();
  await settle();
  assert.equal(location.search, "?page=badges");
  assert.equal(main.querySelector(".skill-sheet strong")!.textContent, "floor 1");
  assert.match(main.querySelector(".skill-facts")!.textContent ?? "", /Linked from\s*Scheduling rules/);

  history.back();
  await settle();
  await settle();
  assert.equal(main.querySelector("h1")!.textContent, "Scheduling rules");
});

test("an edit saves multi-line Markdown against the version read, and a page changed meanwhile keeps the draft", async () => {
  const main = await open(BOT, "?page=badges");
  assert.equal(main.querySelector("h1")!.textContent, "Badges");
  button(main, "Edit").click();
  const [name, description, body] = main.querySelectorAll<HTMLTextAreaElement>(".memory-doc :is(input, textarea)");
  assert.deepEqual(
    [name!.value, description!.value, body!.value],
    ["Badges", "Where to get one", "Front desk, **floor 1**."],
  );
  type(body!, "## Where\n\nSecurity desk.\n\n## When\n\nBefore 5:30.");
  window.confirm = () => false;
  history.back();
  await settle();
  window.confirm = () => true;
  assert.equal(location.search, "?page=badges");
  assert.equal(main.querySelector<HTMLTextAreaElement>(".skill-sheet-input")!.value.split("\n").length, 7);
  rival = { ...books[`persona:${BOT}`]!.pages[1]!, version: 4, body: "Moved to floor 2." };
  button(main, "Save").click();
  await settle();
  assert.equal(writes.at(-1)![2] && (writes.at(-1)![2] as { ifVersion: number }).ifVersion, 3);
  assert.match(main.querySelector(".cron-banner")!.textContent ?? "", /changed this page.*Your draft is kept\./);
  assert.match(main.querySelector(".memory-doc-theirs")!.textContent ?? "", /Moved to floor 2\./);
  assert.match(main.querySelector<HTMLTextAreaElement>(".skill-sheet-input")!.value, /^## Where/);

  button(main, "Save over v4").click();
  await settle();
  assert.deepEqual(writes.at(-1), [
    "PUT",
    "badges",
    {
      name: "Badges",
      description: "Where to get one",
      type: "project",
      body: "## Where\n\nSecurity desk.\n\n## When\n\nBefore 5:30.",
      ifVersion: 4,
    },
  ]);
  assert.deepEqual(texts(main, ".skill-sheet h2"), ["Where", "When"]);
  assert.equal(main.querySelector(".cron-banner"), null);

  [...main.querySelectorAll<HTMLButtonElement>(".memory-doc-history button")].at(-1)!.click();
  await settle();
  assert.match(main.querySelector(".cron-banner")!.textContent ?? "", /Version 1/);
  assert.equal(main.querySelector(".skill-sheet")!.textContent?.trim(), "First draft.");
});

test("a page is added from a name, a description and a body, and forgetting it returns to the list", async () => {
  const main = await open(BOT);
  button(main, "Add page").click();
  const [name, description, body] = main.querySelectorAll<HTMLTextAreaElement>(".memory-doc :is(input, textarea)");
  type(name!, "Parking");
  assert.equal(button(main, "Add page").disabled, true);
  type(description!, "Where visitors park");
  type(body!, "Use **P2**.\n\nSee [[badges]].");
  button(main, "Add page").click();
  await settle();
  assert.deepEqual(writes.at(-1), [
    "POST",
    "",
    { name: "Parking", description: "Where visitors park", type: "project", body: "Use **P2**.\n\nSee [[badges]]." },
  ]);
  assert.equal(location.search, "?page=parking");
  assert.equal(main.querySelector(".skill-sheet a")!.textContent, "Badges");

  button(main, "Forget").click();
  button(main, "Forget").click();
  await settle();
  assert.deepEqual(writes.at(-1), ["DELETE", "parking", "1"]);
  assert.equal(location.search, "");
  assert.deepEqual(texts(main, ".list-row-title"), ["Index", "Scheduling rules", "Badges"]);
});

test("a notebook you can only read offers no way to change it", async () => {
  const main = await open(HELPER);
  assert.deepEqual(texts(main, ".list-row-title"), ["Index", "Payday"]);
  assert.match(main.querySelector(".pane-subtitle")!.textContent ?? "", /View only/);
  assert.equal(main.querySelector(".list-page-actions .btn"), null);
  [...main.querySelectorAll<HTMLAnchorElement>(".list-row")][1]!.click();
  await settle();
  assert.equal(main.querySelector(".skill-sheet")!.textContent?.trim(), "The 15th.");
  assert.deepEqual([button(main, "Edit"), button(main, "Forget")], [undefined, undefined]);
});

test("a notebook without pages, a Bot's or your own, opens as plain facts", async () => {
  const main = await open(GREETER);
  assert.deepEqual(texts(main, ".notebook-entry-fact"), ["Prefers terse replies"]);
  notebooks = [own];
  const alone = await open(null);
  assert.equal(location.pathname, "/memory");
  assert.equal(alone.querySelector(".context-back"), null);
  assert.deepEqual(texts(alone, ".notebook-entry-fact"), ["Prefers terse replies"]);
  assert.ok(alone.querySelector("[aria-label='Edit this fact']"));
});
