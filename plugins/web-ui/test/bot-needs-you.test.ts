import assert from "node:assert/strict";
import test, { after } from "node:test";
import { browserEnv } from "./browser-env.ts";

const { vite, close } = await browserEnv({ fetch: async () => Response.json({}) });
after(close);
const { botStatus, botStatusText, compareBotStatus } = await vite.ssrLoadModule("/src/bot-presence.ts");

const chat = (id: string, personaId: string, extra: Record<string, unknown> = {}) => ({
  id,
  title: id,
  type: "dm",
  scopeId: "personal:tester",
  threadRef: `web:tester:${id}`,
  createdAt: 1,
  personaId,
  ...extra,
});
const title = (session: { title: string }) => session.title;

test("a decision waiting on you outranks work in progress; someone else's decision does not", () => {
  const sessions = [
    chat("building", "ada", { working: true }),
    chat("release?", "ada", { working: true, needsYou: true }),
    chat("crunching", "bo", { working: true }),
    chat("theirs", "cy", { awaitingInput: true, subagents: { running: 0, waiting: 1 } }),
  ];
  const [ada, bo, cy] = ["ada", "bo", "cy"].map((id) => botStatus(id, sessions));
  assert.deepEqual([ada.state, bo.state, cy.state], ["waiting", "working", "resting"]);
  assert.deepEqual(ada.waiting.map(title), ["release?"]);
  assert.deepEqual(botStatusText(ada, title, title), { lead: "Needs you in", subject: "release?", time: "" });
  assert.deepEqual(
    [cy, bo, ada].sort(compareBotStatus).map((status) => status.state),
    ["waiting", "working", "resting"],
  );
});
