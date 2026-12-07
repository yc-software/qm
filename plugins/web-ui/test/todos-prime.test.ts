import assert from "node:assert/strict";
import test, { after } from "node:test";
import { browserEnv } from "./browser-env.ts";

const calls: string[] = [];
const todosPin = { id: "seed:todos", seed: "todos", title: "To-dos", position: 0, state: "seed_pending" };
const pins = [todosPin];
const { vite, close } = await browserEnv({
  fetch: async (input, init) => {
    const call = `${init?.method ?? "GET"} ${String(input).split("?")[0]}`;
    calls.push(call);
    if (call === "GET /api/todos") return Response.json({ todos: [], pending: true });
    if (call === "POST /api/seeded-apps/todos") return Response.json({ app: { id: "todos-1" } });
    return Response.json({ limit: 4, pins });
  },
});
after(close);

const { refreshPins } = await vite.ssrLoadModule("/src/app-pins.ts");
await vite.ssrLoadModule("/src/todos-app.ts");
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("loading pins with To-dos starts its list and installs the app once, before it is opened", async () => {
  await refreshPins();
  await settle();
  await refreshPins();
  await settle();
  assert.equal(calls.filter((call) => call === "GET /api/todos").length, 1);
  assert.equal(calls.filter((call) => call === "POST /api/seeded-apps/todos").length, 1);
});
