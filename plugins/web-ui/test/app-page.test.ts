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

test("a framed app tells the page framing it which page it is on, which briefs its chat while the app is showing", async (t) => {
  const outer = new JSDOM("<iframe></iframe>", { url: PORTAL, runScripts: "outside-only" }).window;
  t.after(() => outer.close());
  const holder = outer.document.querySelector("iframe")!;
  holder.setAttribute("src", "https://notes.apps.example.com/?theme=light");
  const shell = holder.contentWindow as unknown as DOMWindow;
  shell.document.write(appShellHtml({ slug: "demo", portalUrl: PORTAL, path: "/" }));
  const page = new JSDOM("<title>Board</title>", { url: `${APP}/board` }).window;
  const app = shell.document.querySelector("#app")!;
  Object.defineProperty(app, "contentWindow", { get: () => page });
  Object.defineProperty(app, "contentDocument", { get: () => page.document });
  const told: unknown[] = [];
  outer.addEventListener("message", (event) => told.push({ ...(event.data as object) }));
  shell.eval(shell.document.querySelector("script")!.textContent!);
  assert.equal(shell.document.body.className, "bare");
  app.dispatchEvent(new shell.Event("load"));
  app.dispatchEvent(new shell.Event("load"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  const sent = { type: "qm:app-page", url: "/board", title: "Board" };
  assert.deepEqual(told, [sent], "told once, to the portal that frames it");

  const { noteFramedAppPage, appPageTurnFields } = await import("../src/app-page.ts");
  const { appState } = await import("../src/shell-state.ts");
  appState.me = { ...appState.me, user: "alice" } as typeof appState.me;
  const report = (origin: string, source: unknown) =>
    noteFramedAppPage(
      new outer.MessageEvent("message", { origin, source: source as Window, data: sent }) as unknown as MessageEvent,
      holder as unknown as HTMLIFrameElement,
      "notes",
    );
  report("https://notes.apps.example.com.evil.example", shell);
  report("https://notes.apps.example.com", page);
  assert.deepEqual(appPageTurnFields("web:alice:app-edit:notes"), {}, "only the framed app, from its own address");
  report("https://notes.apps.example.com", shell);
  const fields = appPageTurnFields("web:alice:app-edit:notes") as { surfaceBriefing: { state: string } };
  assert.equal(fields.surfaceBriefing.state, "Page: /board\nTitle: Board");
  holder.remove();
  assert.deepEqual(appPageTurnFields("web:alice:app-edit:notes"), {}, "not once the app is no longer showing");
});
