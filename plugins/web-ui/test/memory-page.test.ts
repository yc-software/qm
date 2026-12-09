import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
import { browserEnv } from "./browser-env.ts";

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

const fact = (id: string, text: string) => ({ id, text, createdAt: 1, updatedAt: Date.now() });
const fresh = () => ({
  scopeId: "personal:tester",
  editable: true,
  pages: [
    {
      id: "7",
      kind: "topic",
      title: "Travel",
      summary: "How Tess flies.",
      updatedAt: Date.now(),
      facts: [fact("1", "Flies United")],
    },
    { id: "5", kind: "profile", title: "Profile", summary: "Who Tess is.", updatedAt: Date.now(), facts: [] },
    { id: "6", kind: "person", title: "Bo", summary: "A teammate.", updatedAt: Date.now(), facts: [] },
  ],
  unfiled: [fact("2", "Owns billing"), fact("3", "Likes tea")],
});

let book = fresh();
let calls: Call[] = [];

const json = (body: unknown, status = 200) => Promise.resolve(Response.json(body, { status }));

const { vite, close } = await browserEnv({
  dom: { url: "http://localhost/memory" },
  fetch: (input, init) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    if (path === "/api/memory") return json({ facts: [{ id: "1", text: "Flies United", createdAt: 1 }] });
    if (!path.startsWith("/api/memory/pages")) return json({});
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    calls.push({ method, path, body });
    if (path.endsWith("/instruct") && String(body?.instruction).endsWith("?"))
      return json({ ...book, undo: [], explanation: "Travel says Tess flies United." });
    if (path.endsWith("/instruct")) {
      book.pages[0]!.facts.push(fact("9", "Has TSA PreCheck"));
      return json({
        ...book,
        undo: [{ type: "remove", ids: ["9"] }],
        explanation: "Added the PreCheck fact to Travel.",
      });
    }
    if (path.endsWith("/organize")) {
      book.pages[0]!.facts.push(book.unfiled.shift()!);
      return json({ ...book, undo: [{ type: "move", ids: [book.pages[0]!.facts.at(-1)!.id] }] });
    }
    if (method === "POST") {
      book.pages[0]!.facts = book.pages[0]!.facts.filter((kept) => kept.id !== "9");
      return json({ ...book, undo: [] });
    }
    return json(book);
  },
});
after(close);

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function mount(path = "/memory", permissions = ["memory-pages"]): Promise<HTMLElement> {
  window.history.replaceState(null, "", path);
  const main = document.querySelector("main")!;
  const { appState } = await vite.ssrLoadModule("/src/shell-state.ts");
  const memory = await vite.ssrLoadModule("/src/memory.ts");
  appState.currentView = "memory";
  appState.mainEl = main;
  appState.me = { user: "tester", personalScope: "personal:tester", org: "acme", companyName: "Acme", permissions };
  memory.resetMemoryState();
  await memory.renderMemory();
  return main;
}

const texts = (root: ParentNode, selector: string): string[] =>
  [...root.querySelectorAll(selector)].map((el) =>
    el
      .textContent!.split(" ")
      .flatMap((word) => word.trim() || [])
      .join(" "),
  );

function press(root: ParentNode, label: string): void {
  const found = [...root.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => (button.getAttribute("aria-label") ?? button.textContent?.trim()) === label,
  );
  assert.ok(found, `no "${label}" button`);
  found.click();
}

beforeEach(() => {
  book = fresh();
  calls = [];
  document.body.innerHTML = '<div id="app"></div><main></main>';
});

test("with memory pages off, memory is the flat list of facts and no page is asked for", async () => {
  const main = await mount("/memory", []);
  assert.deepEqual(texts(main, ".memory-fact > div > div:first-child"), ["Flies United"]);
  assert.equal(main.querySelector(".memory-bar"), null);
  assert.deepEqual(calls, []);
});

test("memory lists pages by kind with unfiled facts last, and a row opens the page as a document", async () => {
  const main = await mount();
  assert.deepEqual(texts(main, ".list-group h2"), ["You", "Topics", "People", "Not filed yet"]);
  assert.deepEqual(texts(main, ".memory-row-title"), ["Profile", "Travel", "Bo", "Unfiled facts"]);
  assert.deepEqual(texts(main, ".memory-unfiled span"), ["2 facts are not on a page yet."]);

  main.querySelectorAll<HTMLButtonElement>(".chat-row-open")[1]!.click();
  assert.equal(location.pathname, "/memory/7");
  assert.deepEqual(texts(main, ".pane-title"), ["Travel"]);
  assert.deepEqual(texts(main, ".memory-doc dt"), ["Last updated", "Summary", "Details"]);
  assert.deepEqual(texts(main, ".memory-page-fact span"), ["Flies United"]);

  press(main, "Memory");
  assert.equal(location.pathname, "/memory");
  assert.equal(main.querySelector(".memory-doc"), null);
});

test("a request typed in the bar is carried out on the open page, explained, and undone", async () => {
  const main = await mount("/memory/7");
  const input = main.querySelector<HTMLTextAreaElement>(".memory-bar textarea")!;
  assert.equal(input.placeholder, "Tell QM what to change");
  input.value = "I have PreCheck now";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  assert.deepEqual(texts(main, ".memory-bar-status"), ["Working through memory…"]);
  await settle();
  assert.deepEqual(calls.at(-1), {
    method: "POST",
    path: "/api/memory/pages/instruct",
    body: { instruction: "I have PreCheck now", pageId: "7" },
  });
  assert.deepEqual(texts(main, ".memory-page-fact span"), ["Flies United", "Has TSA PreCheck"]);
  assert.deepEqual(texts(main, ".memory-bar-status > span"), ["Memory updated.", "See what changed Undo"]);
  assert.equal(main.querySelector<HTMLTextAreaElement>(".memory-bar textarea")!.value, "");

  press(main, "See what changed");
  assert.deepEqual(texts(main, ".memory-bar-detail"), ["Added the PreCheck fact to Travel."]);
  press(main, "Undo");
  await settle();
  assert.deepEqual(calls.at(-1)!.body, { changes: [{ type: "remove", ids: ["9"] }] });
  assert.deepEqual(texts(main, ".memory-page-fact span"), ["Flies United"]);
  assert.deepEqual(texts(main, ".memory-bar-status > span"), ["Change undone.", ""]);
});

test("a question changes nothing, says so, and offers the answer", async () => {
  const main = await mount("/memory/7");
  const input = main.querySelector<HTMLTextAreaElement>(".memory-bar textarea")!;
  input.value = "Which airline?";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await settle();
  assert.deepEqual(texts(main, ".memory-page-fact span"), ["Flies United"]);
  assert.deepEqual(texts(main, ".memory-bar-status > span"), ["No changes were made.", "See why"]);
  assert.equal(main.querySelector<HTMLTextAreaElement>(".memory-bar textarea")!.value, "");
  press(main, "See why");
  assert.deepEqual(texts(main, ".memory-bar-detail"), ["Travel says Tess flies United."]);
});

test("Organize files unfiled facts pass by pass until none are left, and a reader gets no way to change anything", async () => {
  const main = await mount();
  press(main, "Organize");
  await settle();
  assert.deepEqual(
    calls.filter((call) => call.path.endsWith("/organize")).length,
    2,
    "one pass per request until nothing is unfiled",
  );
  assert.equal(main.querySelector(".memory-unfiled"), null);
  assert.deepEqual(texts(main, ".memory-bar-status > span"), ["Every fact is on a page.", "Undo"]);

  book = fresh();
  book.pages[0] = { ...book.pages[0]!, summary: "", veiled: true } as (typeof book.pages)[0];
  const veiled = await mount();
  assert.deepEqual(texts(veiled.querySelectorAll(".memory-row")[1]!, "button[aria-label]"), []);
  veiled.querySelectorAll<HTMLButtonElement>(".chat-row-open")[1]!.click();
  assert.deepEqual(texts(veiled, ".memory-doc-head button"), []);

  book = { ...fresh(), editable: false };
  const readOnly = await mount("/memory/7");
  assert.equal(readOnly.querySelector(".memory-bar"), null);
  assert.deepEqual(texts(readOnly, ".memory-doc-head button, .memory-page-fact button"), []);
});
