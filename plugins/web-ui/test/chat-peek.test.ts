import assert from "node:assert/strict";
import { after, test } from "node:test";
import { browserEnv } from "./browser-env.ts";

let fetches = 0;
let offline = true;
const env = await browserEnv({
  fetch: (input) => {
    if (!String(input).startsWith("/api/sessions/flaky")) return Promise.resolve(Response.json({ items: [] }));
    fetches++;
    return offline ? Promise.reject(new Error("offline")) : Promise.resolve(Response.json({ items: [] }));
  },
});
after(env.close);

const { appState } = await env.vite.ssrLoadModule("/src/shell.ts");
const { sessionsState, renderList } = await env.vite.ssrLoadModule("/src/sessions.ts");
const { peekTpl, stopPeekLoad } = await env.vite.ssrLoadModule("/src/chat-peek.ts");
const { storeTranscript } = await env.vite.ssrLoadModule("/src/transcript-cache.ts");
const { render } = await env.vite.ssrLoadModule("lit");
appState.me = { user: "regan", personalScope: "personal:regan", org: "test" };

const wait = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const subject = (id: string) => ({ id, title: "Launch", meta: [], slack: false, agent: "QM" });
const item = (seq: number, kind: string, text: string, body: Record<string, unknown> = {}) => ({
  kind,
  sessionId: "s1",
  seq,
  createdAt: seq,
  turnId: null,
  text,
  variant: null,
  hidden: null,
  body,
});

test("a peek names speakers and shows text the way the chat does", () => {
  const items = [
    item(1, "UserMessage", "<app-edit-context>page</app-edit-context>\nmake it blue", {
      display: "make it blue",
      speakerId: "regan",
      name: "Regan",
    }),
    item(2, "UserMessage", "an echo of the agent's own Slack post", { overheard: true, sourceRole: "agent" }),
    item(3, "UserMessage", "a prompt nobody typed", { hidden: true }),
    item(4, "UserMessage", "ship it\n• tests\n• docs", { speakerId: "slack:U123ALICE", name: "Alice Example" }),
    item(5, "AgentMessage", "Shipping `2**10` rows:\n\n- **now**\n- [ ] later"),
  ];
  storeTranscript("s1", { items });
  const host = document.createElement("div");
  render(
    peekTpl(subject("s1"), () => {}, true),
    host,
  );
  assert.deepEqual(
    [...host.querySelectorAll(".peek-line")].map((line) => [
      ...[".peek-who", ".peek-text"].map((part) => line.querySelector(part)!.textContent),
      line.classList.contains("mine"),
    ]),
    [
      ["You", "make it blue", true],
      ["Alice Example", "ship it\n• tests\n• docs", false],
      ["QM", "Shipping 2**10 rows:\nnow\nlater", false],
    ],
  );
});

test("a peek loads only once the pointer rests, and a failed load retries on the next look", async () => {
  const host = document.createElement("div");
  const draw = (rested: boolean) =>
    render(
      peekTpl(subject("flaky"), () => draw(false), rested),
      host,
    );
  draw(false);
  assert.equal(fetches, 0);
  draw(true);
  await wait();
  assert.ok(host.textContent!.includes("Preview unavailable."));
  stopPeekLoad();
  offline = false;
  draw(true);
  await wait();
  assert.equal(fetches, 2);
  assert.ok(host.textContent!.includes("No messages yet."));
});

const chat = (id: string, flags: Record<string, unknown>) => ({
  id,
  threadRef: `web:regan:${id}`,
  scopeId: "personal:regan",
  type: "dm",
  title: id,
  createdAt: 1,
  ...flags,
});
const ul = (appState.listEl = document.body.appendChild(document.createElement("div")));
sessionsState.list = [
  chat("working", { working: true }),
  chat("both", { working: true, awaitingInput: true }),
  chat("idle", {}),
  chat("mentioned", { unread: true, mentions: 2 }),
];
renderList();
const rows = [...appState.listEl.querySelectorAll(".session-row")];
const ids = () => [...ul.querySelectorAll("[data-glide]")].map((e) => e.getAttribute("data-glide")!.split(":").pop());

test("Now holds only chats waiting on you or with an unread mention; a working chat stays in Recent", () => {
  assert.deepEqual(ids(), ["Now", "both", "mentioned", "Recent", "working", "idle"]);
  assert.ok(rows[0]!.querySelector(".row-lead .awaiting-mark"));
  assert.equal(rows[0]!.querySelector(".row-lead .working-mark"), null);
  assert.ok(rows[2]!.querySelector(".row-lead .working-mark"));
  sessionsState.list[3]!.unread = false;
  renderList();
  assert.deepEqual(ids(), ["Now", "both", "Recent", "working", "idle", "mentioned"]);
});

test("a peek opens when the pointer moves over a row, not when a row arrives under a still pointer", async () => {
  const row = rows[3]!.querySelector(".session")!;
  const pointer = (type: string) => row.dispatchEvent(new PointerEvent(type, { pointerType: "mouse", bubbles: true }));
  pointer("pointerenter");
  await wait(500);
  assert.equal(document.querySelector(".chat-peek-card.visible"), null);
  pointer("pointermove");
  await wait(600);
  assert.equal(document.querySelector(".chat-peek-card.visible .peek-title")!.textContent, "idle");
});

test("a peek hides when its row leaves the list", () => {
  assert.ok(document.querySelector(".chat-peek-card.visible"));
  sessionsState.list = sessionsState.list.filter((s: { id: string }) => s.id !== "idle");
  renderList();
  assert.equal(document.querySelector(".chat-peek-card.visible"), null);
});
