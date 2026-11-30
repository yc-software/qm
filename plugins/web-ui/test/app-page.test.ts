import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM, type DOMWindow } from "jsdom";
import { appShellHtml } from "../../../src/deploy/app-shell.ts";
import type { RunActivityEntry } from "../src/items.ts";
import { item } from "./item-fixture.ts";

const PORTAL = "https://portal.example.com";
const APP = "https://demo.apps.example.com";

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("condition did not settle");
}

test("the app bar tells only its chat which page the app is on and snapshots that page on request", async (t) => {
  const dom = new JSDOM(appShellHtml({ slug: "demo", portalUrl: PORTAL, path: "/" }), {
    url: APP,
    runScripts: "outside-only",
  });
  t.after(() => dom.window.close());
  const win = dom.window;
  win.fetch = (async () => ({ ok: false })) as unknown as typeof win.fetch;
  const page = new JSDOM(
    "<!doctype html><title>Board</title><body><h1>Cards</h1><ul id=list><li>Ship it</li></ul></body>",
    { url: `${APP}/board?team=a#/cards/7`, runScripts: "outside-only" },
  ).window;
  Object.defineProperty(page.HTMLElement.prototype, "innerText", {
    get(this: HTMLElement) {
      return this.textContent;
    },
  });
  page.document.createElement = ((create) =>
    function (this: Document, tag: string) {
      const el = create.call(this, tag);
      if (tag === "script")
        queueMicrotask(() => {
          page.eval(readFileSync(new URL("../../../src/deploy/vendor/app-snapshot.js", import.meta.url), "utf8"));
          el.dispatchEvent(new page.Event("load"));
        });
      return el;
    })(page.document.createElement) as typeof page.document.createElement;
  const app = win.document.querySelector<HTMLIFrameElement>("#app")!;
  Object.defineProperty(app, "contentWindow", { get: () => page });
  Object.defineProperty(app, "contentDocument", { get: () => page.document });
  const chat = win.document.querySelector<HTMLIFrameElement>("#chat")!;
  const told: Array<{ data: Record<string, unknown>; origin: string }> = [];
  const chatWindow = {
    postMessage: (data: Record<string, unknown>, origin: string) =>
      told.push({ data: JSON.parse(JSON.stringify(data)) as Record<string, unknown>, origin }),
  };
  Object.defineProperty(chat, "contentWindow", { get: () => chatWindow });
  win.eval(win.document.querySelector("script")!.textContent!);
  const ask = (data: Record<string, unknown>, origin = PORTAL, source: unknown = chatWindow) =>
    win.dispatchEvent(new win.MessageEvent("message", { origin, source: source as Window, data }));

  await until(() => told.some((m) => m.data.type === "qm:app-page"));
  assert.deepEqual(told.at(-1), {
    data: { type: "qm:app-page", url: "/board?team=a#/cards/7", title: "Board" },
    origin: PORTAL,
  });
  told.length = 0;
  ask({ type: "qm:app-page-request" }, "https://attacker.example.com");
  ask({ type: "qm:app-page-request" }, PORTAL, page);
  ask({ type: "qm:app-snapshot-request", id: "x" }, PORTAL, page);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(told.length, 0, "only the chat iframe on the portal origin is answered");

  ask({ type: "qm:app-page-request" });
  assert.equal(told.at(-1)?.data.url, "/board?team=a#/cards/7");
  ask({ type: "qm:app-snapshot-request", id: "a" });
  ask({ type: "qm:app-snapshot-request", id: "b", selector: "#list", html: true });
  ask({ type: "qm:app-snapshot-request", id: "c", selector: "[" });
  await until(() => told.filter((m) => m.data.type === "qm:app-snapshot").length === 3);
  const snap = (id: string) =>
    told.find((m) => m.data.type === "qm:app-snapshot" && m.data.id === id)!.data.snapshot as Record<string, unknown>;
  assert.equal(snap("a").url, `${APP}/board?team=a#/cards/7`);
  assert.equal(snap("a").title, "Board");
  assert.match(String(snap("a").text), /Cards[\s\S]*Ship it/);
  assert.equal(snap("a").html, undefined, "HTML only when asked");
  assert.equal(snap("b").html, '<ul id="list"><li>Ship it</li></ul>');
  assert.match(String(snap("c").error), /selector/i);
});

test("the drawer chat sends the app page and page tool with app turns and answers the tool from the app bar", async (t) => {
  const dom = new JSDOM("<iframe></iframe>", { url: APP });
  const frame = dom.window.document.querySelector("iframe")!.contentWindow! as unknown as DOMWindow;
  const toShell: Array<Record<string, unknown> & { id?: unknown; screenshot?: unknown }> = [];
  dom.window.postMessage = ((data: Record<string, unknown>) =>
    void toShell.push(data)) as typeof dom.window.postMessage;
  const previous = globalThis.window;
  (globalThis as { window?: unknown }).window = frame;
  t.after(() => ((globalThis as { window?: unknown }).window = previous));
  const { watchAppPage, appPageTurnFields, answerAppPageCalls, appPageResult } = await import("../src/app-page.ts");
  const { appState } = await import("../src/shell-state.ts");
  const me = appState.me;
  appState.me = { ...me, user: "alice" } as typeof appState.me;
  t.after(() => (appState.me = me));
  const fromShell = (data: Record<string, unknown>, origin = APP) =>
    frame.dispatchEvent(new frame.MessageEvent("message", { origin, source: dom.window as unknown as Window, data }));

  assert.deepEqual(appPageTurnFields("web:alice:app-edit:demo"), {});
  watchAppPage("demo");
  assert.deepEqual([...toShell], [{ type: "qm:app-page-request" }]);
  assert.deepEqual(appPageTurnFields("web:alice:app-edit:demo"), {}, "nothing until the app bar speaks");
  fromShell({ type: "qm:app-page", url: "/board#/cards/7", title: "Board" }, "https://other.apps.example.com");
  assert.deepEqual(appPageTurnFields("web:alice:app-edit:demo"), {});
  fromShell({ type: "qm:app-page", url: "/board#/cards/7", title: "Board" });
  const fields = appPageTurnFields("web:alice:app-edit:demo") as {
    surfaceBriefing: { name: string; state: string; instructions: string };
    clientTools: Array<{ name: string }>;
  };
  assert.equal(fields.surfaceBriefing.state, "Page: /board#/cards/7\nTitle: Board");
  assert.match(fields.surfaceBriefing.instructions, /call ui__app_page/);
  assert.deepEqual(
    fields.clientTools.map((tool) => tool.name),
    ["ui__app_page"],
  );
  assert.deepEqual(appPageTurnFields("web:alice:app-edit:other"), {});
  assert.deepEqual(appPageTurnFields("web:alice:default"), {});
  assert.deepEqual(appPageTurnFields("web:bob:app-edit:demo"), {}, "only the signed-in person's own app thread");

  const posted: Array<{ path: string; body: { callId: string; result: { content: string; images?: unknown[] } } }> = [];
  const post = async (path: string, body: unknown) => void posted.push({ path, body: body as never });
  const call = item("ToolCall", {
    tool: "ui__app_page",
    callId: "c1",
    body: { client: true, args: { screenshot: true } },
  });
  const activity = [{ item: call }] as RunActivityEntry[];
  answerAppPageCalls(activity, "run-1", post);
  answerAppPageCalls(activity, "run-1", post);
  const request = toShell.find((m) => m.type === "qm:app-snapshot-request")!;
  assert.equal(request.screenshot, true);
  assert.equal(toShell.filter((m) => m.type === "qm:app-snapshot-request").length, 1, "each call is answered once");
  fromShell({
    type: "qm:app-snapshot",
    id: request.id,
    snapshot: { url: "/board#/cards/7", text: "Cards", screenshot: { dataUrl: "data:image/jpeg;base64,AAAA" } },
  });
  await until(() => posted.length === 1);
  assert.equal(posted[0]!.path, "/api/runs/run-1/signal");
  assert.equal(posted[0]!.body.callId, "c1");
  assert.match(posted[0]!.body.result.content, /"screenshot":"attached"[\s\S]*Visible text:\n\nCards/);
  assert.deepEqual(posted[0]!.body.result.images, [{ data: "AAAA", mimeType: "image/jpeg" }]);
  assert.equal(appPageResult({ error: "the app page has not loaded" }).isError, true);
});
