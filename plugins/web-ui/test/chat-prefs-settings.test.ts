import assert from "node:assert/strict";
import { test } from "node:test";
import { browserEnv } from "./browser-env.ts";

test("chat preference rows persist to per-user ui-state", async (t) => {
  const saved: Array<{ key: string; value: unknown }> = [];
  const stored = new Map<string, unknown>();
  let autonomy = false;
  let autonomyFails = false;
  let holdReads: Promise<void> = Promise.resolve();
  let serverStamp = 1;
  const { dom, vite, close } = await browserEnv({
    dom: { url: "http://localhost/settings" },
    html: '<!doctype html><div id="app"></div>',
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.endsWith("/api/ui-state")) {
        if (init?.method === "PUT") {
          const body = JSON.parse(String(init.body)) as { key: string; value: unknown };
          saved.push({ key: body.key, value: body.value });
          stored.set(body.key, body.value);
          return Response.json({ ok: true, updatedAt: 1 });
        }
        await holdReads;
        const key = url.searchParams.get("key")!;
        return Response.json({ value: stored.get(key) ?? null, updatedAt: stored.has(key) ? serverStamp : 0 });
      }
      if (url.pathname.endsWith("/api/full-autonomy")) {
        if (autonomyFails) return Response.json({ message: "down" }, { status: 500 });
        if (init?.method === "PUT") autonomy = JSON.parse(String(init.body)).on;
        return Response.json({ on: autonomy });
      }
      if (init?.method === "POST") stored.set("token", JSON.parse(String(init.body)));
      return Response.json(url.pathname.endsWith("/api/approval-grants") ? { grants: [], sessions: [] } : {});
    },
    plugins: [
      {
        name: "settings-shell-boundary",
        enforce: "pre",
        resolveId(source, importer) {
          if (!["/src/settings.ts", "/src/approval-grants.ts"].some((file) => importer?.endsWith(file))) return;
          if (source === "./shell" || source === "./sessions") return `\0settings-test:${source}`;
        },
        load(id) {
          if (id === "\0settings-test:./shell")
            return 'export { appState, can } from "/src/shell-state.ts"; export const ADMIN_HOME_URL = "/admin"; export function signOut() {}';
          if (id === "\0settings-test:./sessions")
            return "export const sessionsState = { webOnly: false }; export function setWebOnly(value) { sessionsState.webOnly = value; } export const sessionTitle = (session) => session.title;";
        },
      },
    ],
  });
  try {
    const { appState } = await vite.ssrLoadModule("/src/shell-state.ts");
    const { renderSettings } = await vite.ssrLoadModule("/src/settings.ts");
    const prefs = await vite.ssrLoadModule("/src/core-bridge.ts");
    appState.me = { user: "alice", personalScope: "personal:alice", org: "acme" };
    appState.currentView = "settings";
    appState.mainEl = document.querySelector("#app");
    const buttons = (g: string) => [...document.querySelectorAll<HTMLButtonElement>(`[aria-label="${g}"] button`)];
    const choice = (group: string, label: string) => buttons(group).find((el) => el.textContent?.trim() === label)!;
    const navItems = () => [...document.querySelectorAll(".settings-nav-item")].map((el) => el.textContent?.trim());
    const checked = (group: string) =>
      buttons(group)
        .filter((el) => el.getAttribute("aria-checked") === "true")
        .map((el) => el.textContent?.trim());
    let changes = 0;
    const stop = prefs.onChatPrefsChange(() => changes++);

    await t.test("defaults keep today's behavior", () => {
      renderSettings();
      assert.deepEqual(
        navItems(),
        ["General", "My connections", "My spend"],
        "people who aren't admins see their own spend next to General",
      );
      assert.deepEqual(checked("Pin my last message"), ["Pinned"]);
      assert.deepEqual(checked("Sending while QM is working"), ["Queue"]);
      assert.equal(prefs.pinLatestPrompt(), true);
      assert.equal(prefs.alwaysSteer(), false);
    });

    await t.test("owners see Connectors only when the deployment has no app connections", () => {
      appState.me = { ...appState.me, permissions: ["owner"] };
      renderSettings();
      assert.equal(navItems().includes("Connectors"), true);
      appState.me = { ...appState.me, appConnections: true };
      renderSettings();
      assert.equal(navItems().includes("Connectors"), false);
      assert.equal(navItems().includes("My connections"), true);
      appState.me = { user: "alice", personalScope: "personal:alice", org: "acme" };
    });

    await t.test(
      "only people with Auto-pilot see the full autonomy switch, and a failed change keeps the saved state",
      async () => {
        const button = () => document.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Full autonomy"]');
        const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
        renderSettings();
        assert.equal(button(), null);
        appState.me = { ...appState.me, permissions: ["auto-pilot"] };
        renderSettings();
        await settle();
        assert.equal(button()!.getAttribute("aria-checked"), "false");
        button()!.click();
        await settle();
        assert.equal(button()!.getAttribute("aria-checked"), "true");
        autonomyFails = true;
        button()!.click();
        await settle();
        assert.equal(button()!.getAttribute("aria-checked"), "true", "a refused change keeps the saved state");
        assert.match(document.querySelector(".settings-row-error")!.textContent!, /Could not change/);
        appState.me = { user: "alice", personalScope: "personal:alice", org: "acme" };
        renderSettings();
      },
    );

    await t.test("the server value loads at boot unless the user already chose this session", async () => {
      stored.set("pin-latest-prompt", false);
      stored.set("always-steer", false);
      let release!: () => void;
      holdReads = new Promise((resolve) => (release = resolve));
      const loading = prefs.loadChatPrefs();
      choice("Sending while QM is working", "Steer").click();
      release();
      await loading;
      assert.equal(prefs.pinLatestPrompt(), false);
      assert.equal(localStorage.getItem("chat-pref:pin-latest-prompt"), "0");
      assert.equal(prefs.alwaysSteer(), true);
      renderSettings();
      assert.deepEqual(checked("Pin my last message"), ["Off"]);
      assert.deepEqual(checked("Sending while QM is working"), ["Steer"]);
      assert.equal(changes, 2);
    });

    await t.test("choosing an option saves it for the user and notifies open chats", async () => {
      saved.length = 0;
      changes = 0;
      choice("Pin my last message", "Pinned").click();
      choice("Sending while QM is working", "Queue").click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(saved, [
        { key: "pin-latest-prompt", value: true },
        { key: "always-steer", value: false },
      ]);
      assert.deepEqual(checked("Pin my last message"), ["Pinned"]);
      assert.deepEqual(checked("Sending while QM is working"), ["Queue"]);
      assert.equal(prefs.pinLatestPrompt(), true);
      assert.equal(prefs.alwaysSteer(), false);
      assert.equal(changes, 2);
      assert.equal(localStorage.getItem("chat-pref:pin-latest-prompt"), null);
      assert.equal(localStorage.getItem("chat-pref:always-steer"), null);
      choice("Pin my last message", "Off").click();
      assert.deepEqual(saved.at(-1), { key: "pin-latest-prompt", value: false });
      assert.equal(localStorage.getItem("chat-pref:pin-latest-prompt"), "0");
    });

    await t.test("a newer change saved elsewhere reaches the open page on reload", async () => {
      stored.set("always-steer", true);
      serverStamp = Date.now() + 1000;
      await prefs.loadChatPrefs();
      assert.equal(prefs.alwaysSteer(), true);
      assert.deepEqual(checked("Sending while QM is working"), ["Steer"]);
    });

    await t.test("a link to a section scrolls to it once the page has drawn", async () => {
      const scrolled: string[] = [];
      dom.window.HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
        scrolled.push(this.id);
      };
      history.replaceState(null, "", "/settings#approvals");
      renderSettings();
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(scrolled, ["approvals"]);
      history.replaceState(null, "", "/settings");
    });

    await t.test("a personal token expires at the start of the day picked, west of UTC too", () => {
      const [name, expiry] = document.querySelectorAll<HTMLInputElement>("qm-personal-tokens input");
      [process.env.TZ, name.value, expiry.value] = ["America/Los_Angeles", "Laptop", "2027-01-31"];
      name.form?.requestSubmit();
      assert.deepEqual(stored.get("token"), { name: "Laptop", expiresAt: new Date(2027, 0, 31).toISOString() });
    });

    stop();
    appState.currentView = "chats";
    appState.mainEl = null;
  } finally {
    await close();
  }
});
