import assert from "node:assert/strict";
import test, { after } from "node:test";
import { browserEnv } from "./browser-env.ts";

const chat = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  id,
  title,
  type: "dm",
  scopeId: "personal:tester",
  threadRef: `web:tester:${id}`,
  createdAt: 1,
  surface: "web",
  canContinue: true,
  ...extra,
});
const seeded = () => [
  chat("s-plan", "Plan launch"),
  chat("s-bug", "Fix bug", { personaId: "p-ada" }),
  chat("s-stuck", "Stuck chat"),
  chat("s-theirs", "Someone else's", { canContinue: false }),
  chat("s-q1", "Q1 review", { folder: "Sales" }),
  chat("s-deck", "Board deck", { folder: "Board" }),
];
const personas = ["Ada", "Bo"].map((name) => ({ id: `p-${name.toLowerCase()}`, name, description: "", role: "owner" }));
const contexts = [{ scopeId: "personal:tester", kind: "personal", name: null, sessionCount: 4 }];
const puts: Array<[string, unknown]> = [];
const filed: Array<[string, unknown]> = [];

const { vite, close } = await browserEnv({
  fetch: async (input, init) => {
    const path = String(input);
    if (init?.method === "PUT" && path.endsWith("/persona")) {
      puts.push([path, JSON.parse(String(init.body)).personaId]);
      if (path.includes("s-stuck")) return Response.json({ message: "bots are resting" }, { status: 500 });
      return Response.json({ persona: null });
    }
    if (init?.method === "POST" && path.startsWith("/api/sessions/")) {
      const { folder } = JSON.parse(String(init.body)) as { folder: string | null };
      filed.push([path, folder]);
      return Response.json({ session: { ...seeded().find((s) => path.endsWith(s.id)), folder } });
    }
    if (path.startsWith("/api/sessions?")) return Response.json({ sessions: seeded(), nextCursor: null });
    return Response.json({ personas, contexts });
  },
});
after(close);

const { appState, personasState } = await vite.ssrLoadModule("/src/shell-state.ts");
const { sessionsState, renderList } = await vite.ssrLoadModule("/src/sessions.ts");
const { contextsState } = await vite.ssrLoadModule("/src/contexts.ts");
appState.me = { user: "tester", personalScope: "personal:tester", org: "acme" };
appState.listEl = document.querySelector("#app");
personasState.list = personas;
contextsState.list = contexts;
sessionsState.list = seeded();
renderList();

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const group = (name: string) => document.querySelector<HTMLElement>(`section[aria-label="${name}"]`)!;
const titles = (name: string) => [...group(name).querySelectorAll(".tl")].map((el) => el.textContent?.trim());
const transfer = { types: [] as string[], setData: (type: string) => transfer.types.push(type) };
const fire = (el: Element, type: string) => {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { dataTransfer: transfer });
  el.dispatchEvent(event);
  return event.defaultPrevented;
};
const drag = (id: string) => {
  transfer.types = [];
  return fire(document.querySelector(`[data-session-id="${id}"] a.session`)!, "dragstart");
};

test("dropping a chat on a bot's group moves it there, and dropping it on its own group takes it back out", async () => {
  drag("s-plan");
  assert.equal(fire(group("Ada bot"), "dragover"), true);
  assert.equal(group("Ada bot").classList.contains("session-drop-over"), true);
  assert.equal(fire(group("Personal context"), "dragover"), false);
  fire(group("Ada bot"), "drop");
  assert.deepEqual(titles("Ada bot"), ["Plan launch", "Fix bug"]);
  assert.equal(document.querySelector(".session-drop-over"), null);
  await settle();
  drag("s-plan");
  assert.equal(fire(group("Ada bot"), "dragover"), false);
  fire(group("Personal context"), "drop");
  await settle();
  assert.deepEqual(titles("Ada bot"), ["Fix bug"]);
  assert.deepEqual(puts, [
    ["/api/sessions/s-plan/persona", "p-ada"],
    ["/api/sessions/s-plan/persona", null],
  ]);
});

test("a chat the person cannot write in is not accepted, and a refused move goes back with the reason shown", async () => {
  drag("s-theirs");
  assert.equal(fire(group("Bo bot"), "dragover"), false);
  drag("s-stuck");
  transfer.types = ["Files"];
  assert.equal(fire(group("Bo bot"), "dragover"), false);
  drag("s-stuck");
  fire(group("Bo bot"), "drop");
  assert.deepEqual(titles("Bo bot"), ["Stuck chat"]);
  await settle();
  assert.deepEqual(titles("Bo bot"), []);
  assert.ok(titles("Personal context").includes("Stuck chat"));
  assert.equal(document.querySelector(".split-toast")?.textContent, "Couldn't move to Bo: bots are resting");
});

test("dropping a chat on a folder files it there, and dropping a filed chat on its own group or a bot takes it out", async () => {
  drag("s-plan");
  assert.equal(fire(group("Sales folder"), "dragover"), true);
  fire(group("Sales folder"), "drop");
  await settle();
  assert.deepEqual(titles("Sales folder").sort(), ["Plan launch", "Q1 review"]);
  drag("s-deck");
  fire(group("Sales folder"), "drop");
  await settle();
  assert.equal(group("Board folder"), null);
  drag("s-q1");
  assert.equal(fire(group("Sales folder"), "dragover"), false);
  assert.equal(fire(group("Personal context"), "dragover"), true);
  fire(group("Personal context"), "drop");
  drag("s-deck");
  fire(group("Ada bot"), "drop");
  await settle();
  assert.deepEqual(titles("Sales folder"), ["Plan launch"]);
  assert.ok(titles("Personal context").includes("Q1 review"));
  assert.ok(titles("Ada bot").includes("Board deck"));
  assert.deepEqual(puts.at(-1), ["/api/sessions/s-deck/persona", "p-ada"]);
  assert.deepEqual(filed, [
    ["/api/sessions/s-plan", "Sales"],
    ["/api/sessions/s-deck", "Sales"],
    ["/api/sessions/s-q1", null],
    ["/api/sessions/s-deck", null],
  ]);
});

test("renaming a folder shows only the name field, like renaming a chat", () => {
  fire(group("Sales folder").querySelector(".recent-project-toggle")!, "dblclick");
  const head = group("Sales folder").querySelector(".recent-project-head")!;
  assert.equal(head.querySelector("input")?.value, "Sales");
  assert.equal(head.querySelector(".session-menu-btn"), null);
  fire(head.querySelector("input")!, "blur");
});
