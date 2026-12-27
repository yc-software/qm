import assert from "node:assert/strict";
import { test } from "node:test";
import { browserEnv } from "./browser-env.ts";

test("font size setting scales the app and persists per browser", async (t) => {
  const { dom, win, vite, close } = await browserEnv({
    dom: { url: "http://localhost/settings" },
    html: '<!doctype html><div id="app"></div>',
    fetch: async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname.endsWith("/api/ui-state"))
        return Response.json({
          value: url.searchParams.get("key") === "pin-latest-prompt" ? true : null,
          updatedAt: 0,
        });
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
  t.after(close);
  const { appState } = await vite.ssrLoadModule("/src/shell-state.ts");
  const settings = await vite.ssrLoadModule("/src/settings.ts");
  const theme = await vite.ssrLoadModule("/src/theme.ts");
  appState.me = { user: "alice", personalScope: "personal:alice", org: "acme" };
  appState.currentView = "settings";
  appState.mainEl = document.querySelector("#app");
  const root = dom.window.document.documentElement;
  const choice = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Font size"] button')].find(
      (el) => el.textContent?.trim() === label,
    )!;
  const selected = () =>
    [...document.querySelectorAll<HTMLButtonElement>('[aria-label="Font size"] button')]
      .filter((el) => el.getAttribute("aria-checked") === "true")
      .map((el) => el.textContent?.trim());

  theme.applyStoredTheme();
  assert.equal(root.style.getPropertyValue("--font-boost"), "1");
  win.localStorage.setItem("font-size", "large");
  theme.applyStoredTheme();
  assert.equal(root.style.getPropertyValue("--font-boost"), "1.15");
  win.localStorage.removeItem("font-size");
  theme.applyStoredTheme();
  assert.equal(root.style.getPropertyValue("--font-boost"), "1");

  settings.renderSettings();
  assert.deepEqual(selected(), ["Default"]);

  choice("Large").click();
  assert.equal(root.style.getPropertyValue("--font-boost"), "1.15");
  assert.equal(win.localStorage.getItem("font-size"), "large");
  settings.renderSettings();
  assert.deepEqual(selected(), ["Large"]);

  win.localStorage.setItem("font-size", "xlarge");
  win.dispatchEvent(new win.StorageEvent("storage", { key: "font-size" }));
  assert.equal(root.style.getPropertyValue("--font-boost"), "1.3");

  for (const invalid of ["huge", "constructor", "__proto__", "toString"]) {
    win.localStorage.setItem("font-size", invalid);
    theme.applyStoredTheme();
    assert.equal(root.style.getPropertyValue("--font-boost"), "1");
  }

  choice("Extra large").click();
  assert.equal(root.style.getPropertyValue("--font-boost"), "1.3");
  choice("Default").click();
  assert.equal(root.style.getPropertyValue("--font-boost"), "1");
  assert.equal(win.localStorage.getItem("font-size"), null);
});
