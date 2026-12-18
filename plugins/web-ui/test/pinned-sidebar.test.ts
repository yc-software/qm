import assert from "node:assert/strict";
import test, { after } from "node:test";
import { browserEnv } from "./browser-env.ts";

const calls: string[] = [];
const pin = (id: string, title: string, state = "ok", extra = {}) => ({
  id,
  appId: id,
  title,
  position: 0,
  state,
  embeddable: true,
  manage: false,
  ...extra,
});
let pins = [pin("cal-1", "Calendar", "ok", { seed: "calendar" }), pin("gone", "Old tracker", "no_access")];
const { vite, close } = await browserEnv({
  fetch: async (input, init) => {
    const method = init?.method ?? "GET";
    calls.push(`${method} ${String(input)}`);
    if (String(input) === "/api/apps")
      return Response.json({ apps: [{ id: "new", displayName: "Tracker", ownerScopeId: "personal:ada" }] });
    if (method === "DELETE") pins = pins.filter((p) => !String(input).endsWith(p.id));
    if (method === "PUT" && String(input) === "/api/app-pins") {
      const { order } = JSON.parse(String(init?.body)) as { order: string[] };
      pins = order.map((id) => pins.find((p) => p.id === id)!);
      return Response.json({ limit: 2, pins });
    }
    if (method === "PUT") return Response.json({ error: "pin_limit", limit: 2, pins }, { status: 409 });
    return Response.json({ limit: 2, pins });
  },
});
after(close);

const { appState } = await vite.ssrLoadModule("/src/shell-state.ts");
const { pinnedRows, refreshPins, pinsState } = await vite.ssrLoadModule("/src/app-pins.ts");
const { renderApps } = await vite.ssrLoadModule("/src/apps-page.ts");
const { render } = await vite.ssrLoadModule("lit");
appState.me = { user: "ada", personalScope: "personal:ada", org: "o", permissions: [] };
const nav = document.createElement("nav");
document.body.append(nav);
const draw = () => render(pinnedRows({ activeId: null, collapsed: false }), nav);

test("pinned rows grey out lost apps, and the pin button unpins without opening the app", async () => {
  await refreshPins();
  draw();
  const rows = [...nav.querySelectorAll<HTMLAnchorElement>(".pinned-app-row")];
  assert.deepEqual(
    rows.map((r) => [r.textContent?.trim(), r.classList.contains("pinned-unavailable"), r.pathname]),
    [
      ["Calendar", false, "/app/cal-1"],
      ["Old tracker", true, "/app/gone"],
    ],
  );
  let navigated = false;
  nav.addEventListener("click", (e) => (navigated = !e.defaultPrevented));
  rows[1]!.querySelector<HTMLButtonElement>(".pin-btn")!.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(navigated, false);
  assert.ok(calls.includes("DELETE /api/app-pins/gone"));
  assert.deepEqual(
    pinsState.pins.map((p: { id: string }) => p.id),
    ["cal-1"],
  );
});

test("dragging a pinned row above another saves the new order", async () => {
  pins = [pin("cal-1", "Calendar"), pin("todo-1", "To-dos")];
  await refreshPins();
  draw();
  const [cal, todos] = [...nav.querySelectorAll<HTMLAnchorElement>(".pinned-app-row")];
  const data = { types: [] as string[], setData: (type: string) => data.types.push(type) };
  const drag = (row: Element, type: string) =>
    row.dispatchEvent(
      Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), { dataTransfer: data }),
    );
  drag(todos!, "dragstart");
  drag(cal!, "dragover");
  draw();
  assert.ok(nav.querySelector(".pinned-app-row.pin-drop-before"));
  drag(cal!, "drop");
  await new Promise((r) => setTimeout(r, 0));
  draw();
  assert.ok(calls.includes("PUT /api/app-pins"));
  assert.deepEqual(
    [...nav.querySelectorAll(".pinned-app-row")].map((r) => r.textContent?.trim()),
    ["To-dos", "Calendar"],
  );
  await refreshPins();
  assert.deepEqual(
    pinsState.pins.map((p: { id: string }) => p.id),
    ["todo-1", "cal-1"],
  );
});

test("the Apps page pin button pins without opening the app, and at the limit asks which pin to replace", async () => {
  pins = [pin("cal-1", "Calendar"), pin("b", "Board")];
  appState.currentView = "apps";
  const main = document.createElement("main");
  appState.mainEl = main;
  await renderApps();
  const button = main.querySelector<HTMLButtonElement>(".app-row .pin-btn")!;
  assert.equal(button.getAttribute("aria-label"), "Pin Tracker to sidebar");
  button.click();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(calls.includes("PUT /api/app-pins/new"));
  assert.ok(!calls.includes("GET /api/apps/new"));
  const dialog = document.querySelector(".app-pin-replace-dialog");
  assert.match(dialog?.textContent ?? "", /Replace a pin with Tracker\?/);
  assert.equal(dialog?.querySelectorAll("li").length, 2);
  assert.ok(!calls.some((c) => c.startsWith("DELETE /api/app-pins/b")));
});

test("loading pins with To-dos starts its list once, before it is opened", async () => {
  await vite.ssrLoadModule("/src/todos-app.ts");
  pins = [pin("seed:todos", "To-dos", "seed_pending", { seed: "todos" })];
  await refreshPins();
  await refreshPins();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.filter((c) => c.startsWith("GET /api/todos")).length, 1);
});
