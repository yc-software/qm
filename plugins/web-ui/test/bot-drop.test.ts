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
  chat("s-main", "Main chat", { threadRef: "web:tester:main:personal" }),
];
const personas = ["Ada", "Bo"].map((name) => ({ id: `p-${name.toLowerCase()}`, name, description: "", role: "owner" }));
const contexts = [{ scopeId: "personal:tester", kind: "personal", name: null, sessionCount: 4 }];
const puts: Array<[string, unknown]> = [];

const { vite, close } = await browserEnv({
  fetch: async (input, init) => {
    const path = String(input);
    if (init?.method === "PUT" && path.endsWith("/persona")) {
      puts.push([path, JSON.parse(String(init.body)).personaId]);
      if (path.includes("s-stuck")) return Response.json({ message: "bots are resting" }, { status: 500 });
      return Response.json({ persona: null });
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

test("a main chat or a chat the person cannot write in is not accepted, and a refused move goes back with the reason shown", async () => {
  for (const id of ["s-theirs", "s-main"]) {
    drag(id);
    assert.equal(fire(group("Bo bot"), "dragover"), false);
  }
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
