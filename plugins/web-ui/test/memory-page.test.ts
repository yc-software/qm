import assert from "node:assert/strict";
import test, { after } from "node:test";
import { browserEnv } from "./browser-env.ts";

const BOT = "95610d81-0000-4000-8000-000000000001";
const HELPER = "40249268-0000-4000-8000-000000000002";
const own = { scopeId: "personal:tester", canEdit: true, updatedAt: 3 };
const onboarder = { scopeId: `persona:${BOT}`, bot: { id: BOT, name: "Onboarder" }, canEdit: true, updatedAt: 2 };
const helper = { scopeId: `persona:${HELPER}`, bot: { id: HELPER, name: "Payroll Helper" }, canEdit: false };
let notebooks: object[] = [own, onboarder, helper];
const stored: Record<string, Array<{ id: string; text: string; createdAt: number }>> = {
  "": [{ id: "f1", text: "Prefers terse replies", createdAt: 1 }],
  [onboarder.scopeId]: [{ id: "t1", text: "Badges — where to get one || Front desk, **floor 1**.", createdAt: 1 }],
  [helper.scopeId]: [
    {
      id: "p1",
      text: "Payday || - The 15th. (Ana, 2026-12-01) - Moves earlier on holidays. (Ana, 2026-12-02)",
      createdAt: 1,
    },
  ],
};
const writes: Array<[string, string, unknown]> = [];

const { vite, close } = await browserEnv({
  dom: { url: "http://localhost/memory" },
  fetch: (input, init) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/memory/notebooks") return Promise.resolve(Response.json({ notebooks }));
    if (url.pathname !== "/api/memory") return Promise.resolve(Response.json({}));
    const scope = url.searchParams.get("scope") ?? "";
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      const body = JSON.parse(String(init?.body));
      writes.push([method, scope, body]);
      if (method === "PATCH") stored[scope] = body.facts.map((fact: object) => ({ ...fact, createdAt: 1 }));
      if (method === "DELETE") stored[scope] = stored[scope]!.filter((fact) => !body.ids.includes(fact.id));
    }
    return Promise.resolve(Response.json({ facts: stored[scope] }));
  },
});
after(close);

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function open(item: string | null) {
  document.body.innerHTML = '<div id="app"></div><main></main>';
  const main = document.querySelector("main")!;
  const { appState } = await vite.ssrLoadModule("/src/shell.ts");
  const memory = await vite.ssrLoadModule("/src/memory.ts");
  appState.currentView = "memory";
  appState.mainEl = main;
  appState.me = { user: "tester", personalScope: "personal:tester", org: "test" };
  memory.resetMemoryState();
  if (item) memory.openNotebookById(item);
  await memory.renderMemory();
  await settle();
  return main;
}

const texts = (root: Element, selector: string) =>
  [...root.querySelectorAll(selector)].map((el) => el.textContent?.trim());

test("Memory lists your notebook and each Bot's by name, and a Bot's notebook opens as editable topics", async () => {
  const main = await open(null);
  assert.deepEqual(texts(main, ".list-row-title"), ["Your memory", "Onboarder", "Payroll Helper"]);
  assert.doesNotMatch(main.textContent ?? "", /persona:|95610d81/);

  [...main.querySelectorAll<HTMLAnchorElement>(".list-row")][1]!.click();
  await settle();
  assert.equal(location.pathname, `/memory/${BOT}`);
  assert.deepEqual(texts(main, ".notebook-entry-name"), ["Badges"]);
  assert.deepEqual(texts(main, ".notebook-entry-hook"), ["where to get one"]);
  assert.equal(main.querySelector(".notebook-entry-body strong")?.textContent, "floor 1");
  assert.doesNotMatch(main.querySelector(".notebook")!.textContent ?? "", /\|\|/);

  main.querySelector<HTMLButtonElement>("[aria-label='Edit this topic']")!.click();
  const details = main.querySelector<HTMLTextAreaElement>(".notebook-entry.editing textarea")!;
  assert.deepEqual(
    [...main.querySelectorAll<HTMLInputElement>(".notebook-entry.editing input")].map((input) => input.value),
    ["Badges", "where to get one"],
  );
  assert.equal(details.value, "Front desk, **floor 1**.");
  details.value = "Security desk.";
  details.dispatchEvent(new Event("input"));
  details.form!.dispatchEvent(new Event("submit", { cancelable: true }));
  await settle();
  assert.deepEqual(writes.at(-1), [
    "PATCH",
    onboarder.scopeId,
    { facts: [{ id: "t1", text: "Badges — where to get one || Security desk." }] },
  ]);
  assert.deepEqual(texts(main, ".notebook-entry-body"), ["Security desk."]);

  main.querySelector<HTMLButtonElement>("[aria-label='Forget this topic']")!.click();
  [...main.querySelectorAll<HTMLButtonElement>(".notebook-entry-actions button")]
    .find((button) => button.textContent?.trim() === "Forget")!
    .click();
  await settle();
  assert.deepEqual(writes.at(-1), ["DELETE", onboarder.scopeId, { ids: ["t1"] }]);
  assert.match(main.textContent ?? "", /Nothing remembered here yet\./);
});

test("a notebook you can only read offers no way to change it", async () => {
  const main = await open(HELPER);
  assert.deepEqual(texts(main, ".notebook-entry-name"), ["Payday"]);
  assert.deepEqual(texts(main, ".notebook-entry-body li"), [
    "The 15th. (Ana, 2026-12-01)",
    "Moves earlier on holidays. (Ana, 2026-12-02)",
  ]);
  assert.match(main.querySelector(".pane-subtitle")!.textContent ?? "", /View only/);
  assert.equal(main.querySelector(".notebook-entry-actions, .list-page-actions .btn"), null);
});

test("with only your own notebook, Memory opens it directly as plain facts", async () => {
  notebooks = [own];
  const main = await open(null);
  assert.equal(location.pathname, "/memory");
  assert.equal(main.querySelector(".context-back"), null);
  assert.deepEqual(texts(main, ".notebook-entry-fact"), ["Prefers terse replies"]);
  assert.ok(main.querySelector("[aria-label='Edit this fact']"));
});
