import assert from "node:assert/strict";
import { test } from "node:test";
import type { RunActivityEntry } from "../src/items.ts";
import { harness, runtimeConfig } from "./deep-link-boot-fixture.ts";
import { item } from "./item-fixture.ts";

const startedAt = Date.now() - 3000;
const session = {
  id: "sess-app",
  type: "dm" as const,
  threadRef: "web:tester:app-edit:demo",
  scopeId: "personal:tester",
  createdAt: startedAt,
  title: "demo",
  canContinue: true,
};
const app = (id: string, name: string, permission: "read" | "write", reloads = 0) => ({
  id,
  name,
  displayName: name,
  status: "running",
  permission,
  currentVersion: 1,
  webUrl: `https://${name}.apps.example.com/`,
  ...(permission === "write" ? { served: { version: 1, ...(reloads ? { live: reloads } : {}) } } : {}),
});
const pin = (id: string, title: string) => ({ id, appId: id, title, position: 0, state: "ok", embeddable: true });
const me = (permissions: string[]) =>
  Response.json({ user: "tester", personalScope: "personal:tester", org: "test", permissions });

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("condition did not settle");
}

const launcher = () => document.querySelector<HTMLButtonElement>(".app-chat-launcher")!;
const panel = () => document.querySelector<HTMLElement>(".app-chat-panel")!;
const frame = () => document.querySelector<HTMLIFrameElement>(".pinned-app-frame");

test("a pinned app you manage has a chat that opens over it, edits it, and stays open for that app only", async () => {
  let reloads = 0;
  const activity: RunActivityEntry[] = [];
  const step = (kind: "ToolCall" | "ToolResult", seq: number) => ({
    item: item(kind, { seq, createdAt: startedAt + seq, tool: "app_files", callId: "c1", body: { action: "edit" } }),
  });
  const run = () => ({ status: "running", alive: true, startedAt, attempt: 1, activity, result: null });
  const h = await harness({
    path: "/app/app-1",
    session,
    listSessions: [session],
    items: [item("UserMessage", { seq: 1, createdAt: startedAt - 1000, text: "make the title teal" })],
    api: (path) => {
      if (path === "/me") return me(["pinned_apps"]);
      if (path.startsWith("/api/runtime-config")) return Response.json(runtimeConfig);
      if (path === "/api/app-pins")
        return Response.json({ limit: 2, pins: [pin("app-1", "demo"), pin("app-2", "notes")] });
      if (path === "/api/apps/app-1") return Response.json({ app: app("app-1", "demo", "write", reloads) });
      if (path === "/api/apps/app-2") return Response.json({ app: app("app-2", "notes", "write") });
      if (path.includes("/api/runs/active"))
        return Response.json(
          path.includes(encodeURIComponent(session.threadRef)) ? { runId: "r1", run: run(), queued: [] } : {},
        );
      if (path.startsWith("/api/runs/r1/events")) throw new TypeError("no sse");
      if (path === "/api/runs/r1") return Response.json(run());
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    await until(() => Boolean(frame()));
    assert.equal(launcher().hidden, false);
    assert.equal(panel().hidden, true);
    assert.equal(
      h.requests.some((path) => path.includes("app-edit")),
      false,
      "a collapsed chat loads nothing",
    );

    launcher().click();
    await until(() => /make the title teal/.test(panel().textContent ?? ""));
    assert.equal(launcher().hidden, true);

    panel().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await until(() => panel().hidden === true);
    assert.equal(document.activeElement, launcher());
    assert.ok(launcher().querySelector(".working-wave"), "the launcher shows a turn is still running");

    const navigations: string[] = [];
    const location = {
      reload: () => assert.fail("a frame on another origin cannot be reloaded in place"),
      replace: (url: string) => navigations.push(url),
    };
    Object.defineProperty(frame(), "contentWindow", { get: () => ({ location }) });
    activity.push(step("ToolCall", 2));
    reloads = 1;
    activity.push(step("ToolResult", 3));
    await until(() => navigations.length === 1);
    assert.deepEqual(navigations, [frame()!.src], "the edit shows without adding a history entry");

    launcher().click();
    await until(() => panel().hidden === false);
    document.querySelector<HTMLAnchorElement>('.navrow[data-pin="app-2"]')!.click();
    await until(() => frame()?.src.startsWith("https://notes.") === true);
    assert.equal(panel().hidden, true, "another app's chat starts collapsed");

    document.querySelector<HTMLAnchorElement>('.navrow[data-pin="app-1"]')!.click();
    await until(() => frame()?.src.startsWith("https://demo.") === true);
    await until(() => /make the title teal/.test(panel().textContent ?? ""));
    assert.equal(panel().hidden, false, "the first app's chat is open as it was left");
  } finally {
    h.switchView("chats");
    await h.close();
  }
});

test("an app you can only view, or one opened without pinned apps, has no chat, rename or icon control", async () => {
  for (const [path, permissions] of [
    ["/app/app-1", ["pinned_apps"]],
    ["/calendar", ["inbox", "loops"]],
  ] as const) {
    const h = await harness({
      path,
      api: (requested) => {
        if (requested === "/me") return me([...permissions]);
        if (requested === "/api/app-pins") return Response.json({ limit: 2, pins: [pin("app-1", "demo")] });
        if (requested === "/api/apps/app-1") return Response.json({ app: app("app-1", "demo", "read") });
        if (requested === "/api/seeded-apps/calendar") return Response.json({ app: app("cal", "calendar", "write") });
        return undefined;
      },
    });
    try {
      h.releaseSessions();
      await h.boot();
      await until(() => Boolean(frame()));
      assert.equal(document.querySelector("qm-app-chat"), null, path);
      assert.equal(document.querySelector(".pinned-app-identity button"), null, path);
    } finally {
      await h.close();
    }
  }
});

test("a pinned app shared read-only that you can still manage, as an org admin can, has its chat", async () => {
  const h = await harness({
    path: "/app/app-1",
    api: (path) => {
      if (path === "/me") return me(["pinned_apps"]);
      if (path === "/api/app-pins")
        return Response.json({ limit: 2, pins: [{ ...pin("app-1", "demo"), manage: true }] });
      if (path === "/api/apps/app-1") return Response.json({ app: app("app-1", "demo", "read") });
      return undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    await until(() => Boolean(frame()));
    assert.ok(document.querySelector("qm-app-chat"));
  } finally {
    await h.close();
  }
});

test("the bar over a pinned app you manage opens its chat, renames it and changes its icon", async () => {
  const saved: { name?: string; displayName?: string | undefined; icon?: { kind: string } } = {};
  const mine = () => ({ ...app("app-1", "demo", "write"), ...saved });
  const h = await harness({
    path: "/app/app-1",
    api: (path, init) => {
      if (path === "/me") return me(["pinned_apps"]);
      if (path === "/api/app-pins")
        return Response.json({ limit: 2, pins: [{ ...pin("app-1", "demo"), app: mine() }] });
      if (path === "/api/apps/app-1/display-name" || path === "/api/apps/app-1/icon")
        Object.assign(saved, JSON.parse(String(init!.body)));
      return path.startsWith("/api/apps/app-1") ? Response.json({ app: mine() }) : undefined;
    },
  });
  try {
    h.releaseSessions();
    await h.boot();
    await until(() => Boolean(frame()));
    const bar = document.querySelector<HTMLElement>(".pinned-app-page.full-bleed > .pane-head")!;
    const chat = bar.querySelector<HTMLButtonElement>('[aria-label^="Chat with"]')!;
    chat.click();
    await until(() => panel().hidden === false && chat.getAttribute("aria-expanded") === "true");

    bar.querySelector<HTMLButtonElement>(".pinned-app-title")!.click();
    const input = bar.querySelector<HTMLInputElement>("input")!;
    assert.equal(document.activeElement, input);
    input.value = "Board";
    input.dispatchEvent(new window.Event("input"));
    input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await until(() => bar.querySelector(".pinned-app-title")?.textContent?.trim() === "Board");

    bar.querySelector<HTMLButtonElement>('[aria-label="Change icon"]')!.click();
    await until(() => Boolean(document.querySelector(".project-icon-cell")));
    document.querySelector<HTMLButtonElement>(".project-icon-cell")!.click();
    await until(() => Boolean(document.querySelector('.navrow[data-pin="app-1"] .project-icon')));
    assert.ok(bar.querySelector(".project-icon"), "the bar shows the new icon too");
    assert.deepEqual([saved.displayName, saved.icon?.kind], ["Board", "emoji"]);

    Object.assign(saved, { name: "board", displayName: undefined });
    await h.refreshPins();
    await until(() => bar.querySelector(".pinned-app-title")?.textContent?.trim() === "board");
    assert.ok(
      bar.querySelector(".project-icon"),
      "a change made elsewhere replaces the page's copy and keeps the icon",
    );
  } finally {
    h.switchView("chats");
    await h.close();
  }
});
