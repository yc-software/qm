import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM, type DOMWindow } from "jsdom";
import { appShellHtml } from "../../../src/deploy/app-shell.ts";

const PORTAL = "https://portal.example.com";
const APP = "https://demo.apps.example.com";

test("the app bar tells only its chat which page the app is on, and the chat briefs its own app's turns with it", async (t) => {
  const shell = new JSDOM(appShellHtml({ slug: "demo", portalUrl: PORTAL, path: "/" }), {
    url: APP,
    runScripts: "outside-only",
  });
  t.after(() => shell.window.close());
  const win = shell.window;
  win.fetch = (async () => ({ ok: false })) as unknown as typeof win.fetch;
  const page = new JSDOM("<title>Board</title>", { url: `${APP}/board?team=a#/cards/7` }).window;
  Object.defineProperty(win.document.querySelector("#app"), "contentWindow", { get: () => page });
  Object.defineProperty(win.document.querySelector("#app"), "contentDocument", { get: () => page.document });
  const told: unknown[] = [];
  const chatWindow = { postMessage: (data: object, origin: string) => told.push([{ ...data }, origin]) };
  Object.defineProperty(win.document.querySelector("#chat"), "contentWindow", { get: () => chatWindow });
  win.eval(win.document.querySelector("script")!.textContent!);
  const ask = (origin: string, source: unknown) =>
    win.dispatchEvent(
      new win.MessageEvent("message", { origin, source: source as Window, data: { type: "qm:app-page-request" } }),
    );
  ask("https://attacker.example.com", chatWindow);
  ask(PORTAL, page);
  assert.deepEqual(told, [], "only the portal chat may ask");
  ask(PORTAL, chatWindow);
  const sent = { type: "qm:app-page", url: "/board?team=a#/cards/7", title: "Board" };
  assert.deepEqual(told, [[sent, PORTAL]]);

  const frame = new JSDOM("<iframe></iframe>", { url: APP }).window;
  const chat = frame.document.querySelector("iframe")!.contentWindow! as unknown as DOMWindow;
  const previous = globalThis.window;
  (globalThis as { window?: unknown }).window = chat;
  t.after(() => ((globalThis as { window?: unknown }).window = previous));
  const { watchAppPage, appPageTurnFields } = await import("../src/app-page.ts");
  const { appState } = await import("../src/shell-state.ts");
  appState.me = { ...appState.me, user: "alice" } as typeof appState.me;
  const fromShell = (origin: string) =>
    chat.dispatchEvent(new chat.MessageEvent("message", { origin, source: frame as unknown as Window, data: sent }));
  watchAppPage("demo");
  fromShell("https://other.apps.example.com");
  assert.deepEqual(appPageTurnFields("web:alice:app-edit:demo"), {});
  fromShell(APP);
  const fields = appPageTurnFields("web:alice:app-edit:demo") as { surfaceBriefing: { state: string } };
  assert.equal(fields.surfaceBriefing.state, "Page: /board?team=a#/cards/7\nTitle: Board");
  assert.deepEqual(appPageTurnFields("web:alice:app-edit:other"), {});
  assert.deepEqual(appPageTurnFields("web:bob:app-edit:demo"), {}, "only the signed-in person's own app thread");
});
