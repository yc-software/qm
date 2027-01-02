import assert from "node:assert/strict";
import { after, afterEach, beforeEach, test } from "node:test";
import { browserEnv } from "./browser-env.ts";

type Pending = { path: string; signal: AbortSignal; resolve: (body: unknown) => void; reject: (error: Error) => void };
let requests: Pending[] = [];
let titleRequests: Pending[] = [];
let resourceRequests: Pending[] = [];
let opened: string[] = [];
let reads: string[] = [];
let release = () => {};
let held = Promise.resolve();
const hold = () => {
  held = new Promise((resolve) => (release = resolve));
};
const shown = () => [reads, location.pathname, Boolean(document.querySelector(".readonly-chat"))];
const sessions = ["old", "document", "first", "second", "chat", "chat1"].map((id) => ({
  id,
  threadRef: `web:tester:${id}`,
  scopeId: "personal:tester",
  title: id,
  createdAt: 1,
}));
const runtimeConfig = {
  scopeId: "personal:tester",
  models: [],
  modelCatalog: {},
  orgDefault: { modelId: "m", revision: 1 },
  scopeOverride: null,
  effective: { modelId: "m" },
  upgradeAvailable: false,
};
const env = await browserEnv({
  fetch: (input, init) => {
    const path = String(input);
    const chats = path.startsWith("/api/search?");
    let queue = resourceRequests;
    if (chats) queue = path.endsWith("&titles=1") ? titleRequests : requests;
    if (chats || path.startsWith("/api/resources/search?"))
      return new Promise<Response>((resolve, reject) =>
        queue.push({
          path,
          signal: init!.signal!,
          resolve: (body) => resolve(Response.json(body)),
          reject,
        }),
      );
    const id = path.match(/^\/api\/sessions\/([^/?]+)\?/)?.[1];
    if (id && !document.querySelector(".chat-search-input")) opened.push(id);
    if (path.startsWith("/api/runtime-config")) return Promise.resolve(Response.json(runtimeConfig));
    if (path.endsWith("/approvals")) return Promise.resolve(Response.json({ approvals: [] }));
    if (path.startsWith("/api/sessions?")) return Promise.resolve(Response.json({ sessions }));
    if (id) {
      reads.push(id);
      return held.then(() => {
        init?.signal?.throwIfAborted();
        return Response.json({ session: sessions.find((s) => s.id === id), items: [] });
      });
    }
    return Promise.resolve(Response.json({}));
  },
});
const realLocation = env.dom.window.location;
Object.defineProperty(globalThis, "location", {
  configurable: true,
  writable: true,
  value: new Proxy(
    {},
    {
      get: (_, key) =>
        key === "assign" ? (href: string) => opened.push(href) : (Reflect.get(realLocation, key) as unknown),
    },
  ),
});
after(env.close);

let openChatSearch: () => void;

beforeEach(async () => {
  requests = [];
  titleRequests = [];
  resourceRequests = [];
  opened = [];
  reads = [];
  document.body.innerHTML = '<div id="app"></div><main></main>';
  env.vite.moduleGraph.invalidateAll();
  const { appState } = await env.vite.ssrLoadModule("/src/shell.ts");
  const { sessionsState } = await env.vite.ssrLoadModule("/src/sessions.ts");
  ({ openChatSearch } = await env.vite.ssrLoadModule("/src/search.ts"));
  appState.me = { user: "tester", personalScope: "personal:tester", org: "test" };
  appState.currentView = "chats";
  appState.mainEl = document.querySelector("main");
  sessionsState.list = sessions;
  openChatSearch();
});

afterEach(() => {
  if (input()) close();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const fire = () => new Promise((resolve) => setTimeout(resolve, 200));
const input = () => document.querySelector<HTMLInputElement>(".chat-search-input");
const type = (value: string) => {
  input()!.value = value;
  input()!.dispatchEvent(new InputEvent("input", { bubbles: true }));
};
const press = (key: string, init: KeyboardEventInit = {}, target: Element = input()!) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
const close = () => press("Escape");
const results = () => document.querySelector(".chat-search-results")?.textContent ?? "";
const texts = (selector: string) => [...document.querySelectorAll(selector)].map((el) => el.textContent);
const chatRows = () => texts(".chat-search-row.hit .chat-search-snippet");
const chatTitles = () => texts(".chat-search-row.chat .chat-search-title");
const resourceRows = () => texts(".chat-search-row.resource .chat-search-title");
const searching = /Searching messages…/;
const asked = () => document.querySelector("main")!.textContent!.includes("Find the chat");
const hit = (sessionId: string) => ({ sessionId, entryType: "user", snippet: `${sessionId} text`, createdAt: 1 });
const resource = (title: string) => ({ kind: "skills", id: title.toLowerCase(), title, snippet: "" });

for (const outcome of ["resolve", "reject"] as const) {
  test(`typing invalidates an old ${outcome} before the next debounce fires`, async () => {
    type("old");
    await fire();
    type("document");
    assert.equal(requests[0]!.signal.aborted, true);
    if (outcome === "resolve") requests[0]!.resolve({ hits: [hit("old")] });
    else requests[0]!.reject(new Error("timeout"));
    await settle();
    assert.deepEqual(chatRows(), []);
    assert.doesNotMatch(results(), /Search failed/);
    assert.match(results(), searching);
    await fire();
    requests[1]!.resolve({ hits: [hit("document")] });
    await settle();
    assert.deepEqual(chatRows(), ["document text"]);
    assert.doesNotMatch(results(), searching);
  });
}

test("new input clears selectable stale hits and previous errors", async () => {
  type("old");
  await fire();
  requests[0]!.resolve({ hits: [hit("old")] });
  await settle();
  assert.deepEqual(chatRows(), ["old text"]);
  type("older");
  assert.deepEqual(chatRows(), []);
  await fire();
  requests[1]!.reject(new Error("timeout"));
  await settle();
  assert.match(results(), /Search failed/);
  type("document");
  assert.deepEqual(chatRows(), []);
  assert.doesNotMatch(results(), /Search failed/);
});

test("closing and reopening cannot accept a previous request", async () => {
  type("old");
  await fire();
  close();
  openChatSearch();
  requests[0]!.resolve({ hits: [hit("old")] });
  await settle();
  assert.deepEqual(chatRows(), []);
  assert.equal(input()!.value, "");
  assert.deepEqual(chatTitles(), ["old", "document", "first", "second", "chat", "chat1"]);
  press("Enter");
  await settle();
  assert.equal(opened[0], "old");
});

test("clearing the query cancels pending and in-flight searches", async () => {
  type("old");
  await fire();
  type("document");
  type("");
  await fire();
  assert.equal(requests.length, 1);
  requests[0]!.resolve({ hits: [hit("old")] });
  await settle();
  assert.deepEqual(chatRows(), []);
  assert.doesNotMatch(results(), searching);
});

test("search leaves composition keys to the IME and ignores Enter outside the input or while loading", async () => {
  for (const init of [{ isComposing: true }, { keyCode: 229 }])
    for (const key of ["Enter", "ArrowDown", "ArrowUp", "Escape"]) assert.equal(press(key, init), true);
  for (const control of document.querySelectorAll(".chat-search-cancel, .chat-search-row:not(.selected)"))
    assert.equal(press("Enter", {}, control) && press("ArrowDown", {}, control) && press("Tab", {}, control), true);
  input()!.focus();
  document.querySelectorAll<HTMLElement>(".chat-search-row")[2]!.focus();
  await fire();
  assert.deepEqual(texts(".chat-search-row.selected .chat-search-title, .peek-title"), ["first", "first"]);
  type("zzq");
  press("Enter");
  await settle();
  assert.deepEqual([asked(), opened], [false, []]);
});

test("a focused row keeps its target and the selection through late results and pointer movement", async () => {
  type("zzq");
  await fire();
  titleRequests[0]!.resolve({ hits: [{ ...hit("first"), entryType: "title" }] });
  await settle();
  document.querySelector<HTMLElement>(".chat-search-row.chat")!.focus();
  requests[0]!.resolve({ hits: [hit("second")] });
  await settle();
  assert.equal(document.activeElement, document.querySelector(".chat-search-palette"));
  press("Tab", { shiftKey: true }, document.activeElement!);
  assert.equal(document.activeElement, input());
  type("zzqq");
  await fire();
  document.querySelector<HTMLElement>(".chat-search-ask")!.focus();
  titleRequests[1]!.resolve({ hits: ["first", "second"].map((id) => ({ ...hit(id), entryType: "title" })) });
  await settle();
  assert.equal(document.querySelector(".chat-search-row.selected"), document.activeElement);
  input()!.focus();
  assert.equal(document.querySelector(".chat-search-row.selected"), document.querySelector(".chat-search-row"));
  const tabbed = document.querySelector<HTMLElement>(".chat-search-row.chat")!;
  tabbed.focus();
  requests[1]!.resolve({ hits: ["second", "first"].map((id) => ({ ...hit(id), entryType: "title" })) });
  await settle();
  assert.equal(document.activeElement, tabbed);
  document.querySelector(".chat-search-ask")!.dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
  tabbed.dispatchEvent(new Event("focus"));
  assert.equal(document.querySelector(".chat-search-row.selected"), tabbed);
  input()!.focus();
  assert.equal(document.querySelector(".chat-search-row.selected"), document.querySelector(".chat-search-row"));
  tabbed.click();
  await settle();
  assert.deepEqual(opened, ["first"]);
});

test("focusing a row leaves the list in the order the person sees", async () => {
  const { sessionsState } = await env.vite.ssrLoadModule("/src/sessions.ts");
  const first = document.querySelector<HTMLElement>(".chat-search-row")!;
  sessionsState.list = [...sessions].reverse();
  first.focus();
  assert.equal(document.querySelector(".chat-search-row"), first);
});

test("chats come before resources and offset resource selection correctly", async () => {
  type("zzq");
  await fire();
  resourceRequests[0]!.resolve({ hits: [resource("Skill")], failed: [] });
  requests[0]!.resolve({ hits: [] });
  await settle();
  press("Enter");
  assert.deepEqual(opened, ["/skills/skill"]);
  openChatSearch();
  type("zzq");
  await fire();
  resourceRequests[1]!.resolve({ hits: [resource("Skill")], failed: [] });
  requests[1]!.resolve({ hits: [hit("chat1")] });
  await settle();
  press("Enter");
  await settle();
  openChatSearch();
  type("zzq");
  await fire();
  resourceRequests[2]!.resolve({ hits: [resource("Skill")], failed: [] });
  requests[2]!.resolve({ hits: [hit("chat1")] });
  await settle();
  press("ArrowDown");
  press("ArrowDown");
  press("Enter");
  await settle();
  assert.deepEqual(opened, ["/skills/skill", "chat1", "/skills/skill"]);
  openChatSearch();
  type("zzq");
  await fire();
  resourceRequests[3]!.resolve({ hits: [resource("Skill")], failed: [] });
  requests[3]!.resolve({ hits: [hit("chat1")] });
  await settle();
  for (let i = 0; i < 3; i++) press("ArrowDown");
  press("Enter");
  await settle();
  assert.equal(asked(), true);
});

test("title matches render before message search returns and stay first", async () => {
  type("zzq");
  await fire();
  resourceRequests[0]!.resolve({ hits: [resource("Skill")], failed: [] });
  titleRequests[0]!.resolve({ hits: [{ ...hit("first"), entryType: "title", snippet: "first title" }] });
  await settle();
  assert.deepEqual(chatTitles(), ["first"]);
  assert.equal(document.querySelector(".chat-search-row.chat .chat-search-title")!.getAttribute("dir"), "auto");
  assert.match(results(), searching);
  const rows = [...document.querySelectorAll(".chat-search-row")].map((row) => row.textContent ?? "");
  assert.ok(rows.findIndex((t) => t.includes("first")) < rows.findIndex((t) => t.includes("Skill")));
  requests[0]!.resolve({ hits: [{ ...hit("first"), entryType: "title", snippet: "first title" }, hit("second")] });
  await settle();
  assert.deepEqual(chatTitles(), ["first", "second"]);
  assert.deepEqual(chatRows(), ["second text"]);
  assert.doesNotMatch(results(), searching);
  press("Enter");
  await settle();
  assert.deepEqual(opened, ["first"]);
});

test("selection stays on the same chat when its title row becomes message rows", async () => {
  type("zzq");
  await fire();
  titleRequests[0]!.resolve({
    hits: ["first", "second"].map((id) => ({ ...hit(id), entryType: "title", snippet: `${id} title` })),
  });
  await settle();
  press("ArrowDown");
  requests[0]!.resolve({ hits: [hit("first"), { ...hit("first"), seq: 2 }, hit("second")] });
  await settle();
  press("Enter");
  await settle();
  assert.deepEqual(opened, ["second"]);
});

test("a late title reply cannot replace finished message results", async () => {
  type("zzq");
  await fire();
  requests[0]!.resolve({ hits: [hit("second")] });
  await settle();
  titleRequests[0]!.resolve({ hits: [{ ...hit("first"), entryType: "title", snippet: "first title" }] });
  await settle();
  assert.deepEqual(chatRows(), ["second text"]);
});

test("a hit row starts its snippet near the match", async () => {
  type("zzq");
  await fire();
  requests[0]!.resolve({ hits: [{ ...hit("first"), snippet: `${"😀".repeat(150)} zzq found` }] });
  await settle();
  assert.equal(document.querySelector(".chat-search-snippet mark")!.textContent, "zzq");
  assert.ok(chatRows()[0]!.startsWith("…") && chatRows()[0]!.indexOf("zzq") < 30 && chatRows()[0]!.isWellFormed());
});

test("resources are capped per kind", async () => {
  type("zzq");
  await fire();
  requests[0]!.resolve({ hits: [] });
  resourceRequests[0]!.resolve({ hits: ["A", "B", "C", "D", "E"].map(resource), failed: [] });
  await settle();
  assert.deepEqual(resourceRows(), ["A", "B", "C"]);
  assert.match(results(), /Refine your search to see more resource matches/);
});

test("chat results do not wait for resource results, and stale resource replies are ignored", async () => {
  type("old");
  await fire();
  requests[0]!.resolve({ hits: [hit("old")] });
  await settle();
  assert.deepEqual(chatRows(), ["old text"]);
  type("new");
  await fire();
  resourceRequests[0]!.resolve({ hits: [resource("Old")], failed: [] });
  await settle();
  assert.deepEqual(resourceRows(), []);
  resourceRequests[1]!.resolve({ hits: [resource("New")], failed: [] });
  await settle();
  assert.deepEqual(resourceRows(), ["New"]);
  assert.match(results(), searching);
});

test("closing search aborts both requests and prevents old resources reappearing after reopen", async () => {
  type("old");
  await fire();
  close();
  openChatSearch();
  assert.equal(resourceRequests[0]!.signal.aborted, true);
  resourceRequests[0]!.resolve({ hits: [resource("Old")], failed: [] });
  await settle();
  assert.deepEqual(resourceRows(), []);
});

for (const navigate of [false, true]) {
  test(`late resources preserve the ${navigate ? "keyboard-selected" : "first"} chat`, async () => {
    type("zzq");
    await fire();
    requests[0]!.resolve({ hits: [hit("first"), hit("second")] });
    await settle();
    if (navigate) for (let i = 0; i < 2; i++) press("ArrowDown");
    resourceRequests[0]!.resolve({ hits: [resource("One"), resource("Two")], failed: [] });
    await settle();
    press("Enter");
    await settle();
    assert.deepEqual(opened, [navigate ? "second" : "first"]);
  });
}

for (const first of ["chats", "resources"] as const) {
  test(`late ${first === "chats" ? "resources" : "chats"} preserve the explicitly selected ask row`, async () => {
    type("zzq");
    await fire();
    const chats = { hits: [hit("chat")] };
    const resources = { hits: [resource("Resource")], failed: [] };
    if (first === "chats") requests[0]!.resolve(chats);
    else resourceRequests[0]!.resolve(resources);
    await settle();
    press("ArrowDown");
    if (first === "chats") press("ArrowDown");
    if (first === "chats") resourceRequests[0]!.resolve(resources);
    else requests[0]!.resolve(chats);
    await settle();
    press("Enter");
    await settle();
    assert.equal(asked(), true);
    assert.deepEqual(opened, []);
  });
}

test("initial resources select the first result instead of retaining the default ask row", async () => {
  type("zzq");
  await fire();
  const ask = document.querySelector<HTMLElement>(".chat-search-ask")!;
  ask.dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
  ask.focus();
  input()!.focus();
  resourceRequests[0]!.resolve({ hits: [resource("Resource")], failed: [] });
  await settle();
  press("Enter");
  assert.deepEqual(opened, ["/skills/resource"]);
});

test("Enter on a chat whose preview is still loading opens it from that one read", async () => {
  hold();
  await fire();
  press("Enter");
  release();
  await fire();
  assert.deepEqual(shown(), [["old"], "/s/old", true]);
});

test("clicking a row whose peek is still loading opens it from that one read", async () => {
  close();
  const { appState } = await env.vite.ssrLoadModule("/src/shell.ts");
  const { renderList } = await env.vite.ssrLoadModule("/src/sessions.ts");
  appState.listEl = document.querySelector("#app");
  renderList();
  const row = document.querySelector<HTMLElement>('[data-session-id="first"] .session')!;
  hold();
  row.dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse", bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 500));
  row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  row.click();
  release();
  await fire();
  assert.deepEqual(shown(), [["first"], "/s/first", true]);
});

test("clicking a row whose peek already loaded reads it again", async () => {
  close();
  const { appState } = await env.vite.ssrLoadModule("/src/shell.ts");
  const { renderList } = await env.vite.ssrLoadModule("/src/sessions.ts");
  appState.listEl = document.querySelector("#app");
  renderList();
  const row = document.querySelector<HTMLElement>('[data-session-id="second"] .session')!;
  row.dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse", bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 500));
  await fire();
  row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  row.click();
  await fire();
  assert.deepEqual(shown(), [["second", "second"], "/s/second", true]);
});

test("More results asks for a longer list, so filtered or title hits never shift the next page", async () => {
  type("zzq");
  await fire();
  requests[0]!.resolve({ hits: Array.from({ length: 40 }, (_, i) => hit(`s${i}`)) });
  await settle();
  const more = () =>
    [...document.querySelectorAll<HTMLElement>(".chat-search-row")].find((row) =>
      /More results/.test(row.textContent!),
    );
  more()!.click();
  assert.match(requests[1]!.path, /&limit=80$/);
  requests[1]!.resolve({ hits: Array.from({ length: 79 }, (_, i) => hit(`s${i}`)) });
  await settle();
  assert.equal(new Set(chatRows()).size, 79);
  assert.equal(more(), undefined);
});
