import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
import { browserEnv } from "./browser-env.ts";

const persona = (id: string, name: string, role: string, memoryPages = true) => ({
  id,
  name,
  description: "",
  instructions: "",
  createdBy: "tester",
  createdAt: 1,
  updatedAt: 1,
  version: 1,
  role,
  access: [],
  credentials: [],
  ...(memoryPages ? { memoryPages } : {}),
});
const NOW = Date.now();
const personas = [
  persona("p-ada", "Ada", "owner"),
  persona("p-bo", "Bo", "read"),
  persona("p-cy", "Cy", "owner", false),
];

const page = (slug: string, name: string, description: string, body: string, links: string[] = []) => ({
  slug,
  name,
  description,
  type: "project",
  body,
  version: 3,
  createdAt: NOW,
  updatedAt: NOW,
  updatedBy: "ana@example.com",
  links,
});
const RULES =
  "## Why\n\nCalls ran late.\n\n- Offer mornings\n- Ask first\n\nSee [[badges]], [[badges|the desk]] and [[nope]]. Write `[[badges]]` to link.";
const edit = (id: string, text: string, authorId: string) => ({ id, text, authorId, createdAt: NOW });
type Book = {
  writable: boolean;
  omitted?: number;
  pages: Array<ReturnType<typeof page>>;
  edits: Array<ReturnType<typeof edit>>;
};
let books: Record<string, Book> = {};
let writes: Array<[string, string, unknown]> = [];
let applying: Promise<void> = Promise.resolve();
let refused = false;

const json = (body: unknown, status = 200) => Promise.resolve(Response.json(body, { status }));

const { vite, close } = await browserEnv({
  dom: { url: "http://localhost/bots" },
  fetch: async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const sent = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    const [, , area, kind, key = ""] = url.pathname.split("/");
    if (area === "personas")
      return kind ? json({ persona: personas.find((each) => each.id === kind) }) : json({ personas });
    if (area === "runtime-config")
      return json({
        scopeId: url.searchParams.get("scopeId"),
        models: ["alpha"],
        modelCatalog: { alpha: { id: "alpha", label: "Alpha", buttonLabel: "Alpha", provider: "anthropic" } },
        orgDefault: { modelId: "alpha", revision: 1 },
        effective: { modelId: "alpha" },
        scopeOverride: null,
      });
    if (area !== "memory") return json({});
    const book = books[url.searchParams.get("scope") ?? ""];
    if (!book) return json({ error: "not_found", message: "This Bot has no memory pages." }, 404);
    if (method !== "GET") writes.push([method, `${kind}/${key}`, sent]);
    if (method === "POST") {
      await applying;
      if (refused) return json({ error: "edit_failed", message: "The model didn't answer." }, 502);
      const made = edit("e2", sent.text, "tester");
      book.edits.push(made);
      book.pages = [page("jared", "Jared", "Owns onboarding", "Since May."), book.pages[0]!];
      return json(
        {
          edit: made,
          changes: [
            { slug: "scheduling-rules", name: "Scheduling rules", op: "edit", version: 4 },
            { slug: "jared", name: "Jared", op: "create", version: 1 },
            { slug: "badges", name: "Badges", op: "delete", version: 4 },
          ],
        },
        201,
      );
    }
    if (method === "DELETE") {
      book.edits = book.edits.filter((each) => each.id !== key);
      return new Response(null, { status: 204 });
    }
    if (!key)
      return json({
        omitted: book.omitted ?? 0,
        writable: book.writable,
        pages: book.pages.map(({ body: _body, links: _links, ...summary }) => summary),
        edits: book.edits,
      });
    const stored = book.pages.find((each) => each.slug === key);
    if (!stored) return json({ error: "not_found" }, 404);
    if (url.searchParams.get("version")) return json({ page: { ...stored, version: 1, body: "First draft." } });
    return json({
      page: stored,
      linkedFrom: key === "badges" ? ["scheduling-rules"] : [],
      revisions: [
        { version: 3, at: NOW, by: "ana@example.com", op: "edit", source: "edit" },
        { version: 2, at: NOW, by: null, op: "edit", source: "dream", forgotten: true },
        { version: 1, at: NOW, by: null, op: "create", source: "extract" },
      ],
    });
  },
});
after(close);

beforeEach(() => {
  const pages = [
    page("scheduling-rules", "Scheduling rules", "When calls may be booked", RULES, ["badges", "nope"]),
    page("badges", "Badges", "Where to get one", "Front desk, **floor 1**. ![map](https://example.com/map.png)"),
  ];
  const faq = page("faq", "FAQ [v2](https://example.com)", "Ask at https://example.com/a_b", "Soon.");
  books = {
    "persona:p-ada": { writable: true, pages, edits: [edit("e1", "Forget the old vendor", "ana@example.com")] },
    "persona:p-bo": { writable: false, omitted: 1, pages: [faq, pages[1]!], edits: [] },
  };
  writes = [];
  applying = Promise.resolve();
  refused = false;
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function visit(path: string) {
  const main = document.querySelector("main")!;
  main.replaceChildren();
  const { appState } = await vite.ssrLoadModule("/src/shell-state.ts");
  const bots = await vite.ssrLoadModule("/src/personas.ts");
  appState.currentView = "personas";
  appState.mainEl = main;
  appState.me = { user: "tester", personalScope: "personal:tester", org: "acme" };
  history.replaceState(null, "", path);
  bots.openPersonaById(path.split("/")[2]!);
  await bots.renderPersonasPage();
  await settle();
  return main;
}

const texts = (root: Element, selector: string) =>
  [...root.querySelectorAll(selector)].map((el) => el.textContent?.replace(/\s+/g, " ").trim());
const click = async (root: Element, selector: string, label: string) => {
  const found = [...root.querySelectorAll<HTMLElement>(selector)].find((el) => el.textContent?.includes(label));
  assert.ok(found, `no ${selector} reading "${label}"`);
  found.click();
  await settle();
};

test("a Bot's pages open from its page: the index, each page as Markdown with its links, and its history", async () => {
  const main = await visit("/bots/p-ada");
  await click(main, ".bot-head-manage", "Pages");
  assert.equal(location.pathname, "/bots/p-ada/pages");
  assert.deepEqual(texts(main, ".list-row-title"), ["Index", "Scheduling rules", "Badges"]);
  assert.deepEqual(texts(main, ".bot-pages-row-about").slice(1), ["When calls may be booked", "Where to get one"]);

  await click(main, ".list-row", "Index");
  assert.equal(location.search, "?page=MEMORY.md");
  assert.deepEqual(texts(main, ".skill-sheet li"), [
    "Scheduling rules — When calls may be booked",
    "Badges — Where to get one",
  ]);

  await click(main, ".skill-sheet a", "Scheduling rules");
  assert.equal(location.search, "?page=scheduling-rules");
  assert.equal(main.querySelector("h1")?.textContent, "Scheduling rules");
  assert.deepEqual(texts(main, ".skill-sheet li"), ["Offer mornings", "Ask first"]);
  assert.deepEqual(texts(main, ".skill-sheet a"), ["Badges", "the desk"]);
  assert.match(main.querySelector(".skill-sheet")!.textContent!, /and \[\[nope\]\]\. Write \[\[badges\]\] to link\./);
  assert.deepEqual(texts(main, ".bot-pages-history li"), [
    "v3 · Edited on requestAna · just now",
    "v2 · Edited while tidyingjust now · forgotten",
    "v1 · Created after a chatjust now",
  ]);
  assert.deepEqual(texts(main, ".bot-pages-history button > span:first-child"), [
    "v3 · Edited on request",
    "v1 · Created after a chat",
  ]);

  await click(main, ".bot-pages-history button", "v1");
  assert.match(main.querySelector(".cron-banner")!.textContent!, /Version 1 · Created after a chat/);
  assert.equal(main.querySelector(".skill-sheet")!.textContent!.trim(), "First draft.");
  await click(main, ".cron-banner button", "Back to latest");
  assert.equal(main.querySelector(".cron-banner"), null);

  await click(main, ".skill-sheet a", "the desk");
  assert.equal(location.search, "?page=badges");
  assert.deepEqual(texts(main, ".skill-fact h3"), ["Type", "Linked from", "History"]);
  assert.deepEqual(texts(main, ".skill-fact a"), ["Scheduling rules"]);
  assert.deepEqual(texts(main, ".skill-sheet :is(a, img)"), ["map"]);

  history.back();
  await settle();
  assert.equal(main.querySelector("h1")?.textContent, "Scheduling rules");
});

test("an editor tells the Bot what to remember, sees which pages changed, and removes a standing edit", async () => {
  const main = await visit("/bots/p-ada/pages");
  const box = main.querySelector<HTMLTextAreaElement>(".bot-pages-ask textarea")!;
  assert.equal(box.placeholder, "Tell Ada what to remember or forget…");
  assert.deepEqual(texts(main, ".bot-pages-edits li"), ["Forget the old vendor Ana · just now"]);

  let finish = () => {};
  applying = new Promise((resolve) => (finish = resolve));
  box.value = "Jared owns onboarding now";
  box.dispatchEvent(new Event("input"));
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await settle();
  assert.deepEqual(texts(main, ".bot-pages-working"), ["Ada is updating its pages…"]);
  finish();
  await settle();

  assert.deepEqual(writes, [["POST", "edits/", { text: "Jared owns onboarding now" }]]);
  assert.deepEqual(texts(main, ".bot-pages-outcome > p"), ["Jared owns onboarding now"]);
  assert.deepEqual(texts(main, ".bot-pages-outcome li"), [
    "Edited Scheduling rules",
    "Created Jared",
    "Forgotten Badges",
  ]);
  assert.deepEqual(texts(main, ".bot-pages-outcome a"), ["Scheduling rules", "Jared"]);
  assert.deepEqual(texts(main, ".list-row-title"), ["Index", "Jared", "Scheduling rules"]);
  assert.equal(box.value, "");
  assert.equal(texts(main, ".bot-pages-edits li")[1], "Jared owns onboarding now You · just now");

  main.querySelectorAll<HTMLButtonElement>(".bot-pages-edits button")[0]!.click();
  await settle();
  assert.deepEqual(writes.at(-1), ["DELETE", "edits/e1", {}]);
  assert.deepEqual(texts(main, ".bot-pages-edits li"), ["Jared owns onboarding now You · just now"]);

  refused = true;
  box.value = "Forget Jared";
  box.dispatchEvent(new Event("input"));
  main.querySelector<HTMLButtonElement>(".bot-pages-ask .send-btn")!.click();
  await settle();
  assert.deepEqual(texts(main, "[role=alert]"), ["The model didn't answer."]);
  assert.equal(box.value, "Forget Jared");
});

test("a member who can't edit reads the pages, with no standing edits and nothing to type in", async () => {
  const main = await visit("/bots/p-bo/pages");
  assert.deepEqual(texts(main, ".list-row-title"), ["Index", "FAQ [v2](https://example.com)", "Badges"]);
  assert.equal(main.querySelector("textarea, .bot-pages-edits"), null);
  await click(main, ".list-row", "Index");
  assert.deepEqual(texts(main, ".skill-sheet li"), ["FAQ [v2](https://example.com) — Ask at https://example.com/a_b"]);
  assert.deepEqual(texts(main, ".skill-sheet a"), ["FAQ [v2](https://example.com)"]);
  assert.deepEqual(texts(main, ".skill-fact-body"), ["1 of 2 pages", "The oldest 1. Bo can still look them up."]);
});

test("a Bot that keeps no pages offers none", async () => {
  const main = await visit("/bots/p-cy");
  assert.deepEqual(texts(main, ".bot-manage-topbar-right button"), ["Manage", "Files"]);
  assert.deepEqual(texts(await visit("/bots/p-cy/pages"), "[role=alert]"), ["This Bot has no memory pages."]);
});
