import assert from "node:assert/strict";
import { test } from "node:test";
import type { CoreSession } from "../src/core-bridge.ts";
import { harness, SESSION } from "./deep-link-boot-fixture.ts";
import { item } from "./item-fixture.ts";

const at = Date.now() - 86_400_000;
const hour = 3_600_000;
const opening = [
  item("UserMessage", { seq: 0, createdAt: at, text: "Build both halves" }),
  item("AgentMessage", { seq: 1, createdAt: at + 1000, text: "Building." }),
];

function wake(seq: number, start: number, reply = "", body: object = {}) {
  const turnId = `t${seq}`;
  const tool = (n: number, name: string, body: Record<string, unknown>) => [
    item("ToolCall", { seq: seq + n, createdAt: start, turnId, tool: name, callId: `c${seq + n}`, body }),
    item("ToolResult", { seq: seq + n + 1, createdAt: start, turnId, tool: name, callId: `c${seq + n}`, body }),
  ];
  const timing = { workStartedAt: start, workFinishedAt: start + 10_000, personaId: turnId, ...body };
  return [
    item("UserMessage", { seq, createdAt: start, turnId, text: "A delegated task finished.", hidden: true }),
    ...tool(1, "execute", { command: `ls ${turnId}` }),
    ...tool(3, "execute", { command: "pwd" }),
    ...(reply ? [] : tool(5, "finish_silently", { silent: true })),
    item("AgentMessage", { seq: seq + 7, createdAt: start + 10_000, turnId, text: reply, body: timing }),
  ];
}

const post = { createdAt: at + hour, turnId: "p", tool: "web", callId: "p", body: { action: "post", text: "Up." } };
const log = { workStartedAt: at + hour, workFinishedAt: at + hour + 10_000 };
const posted = [
  ...opening,
  item("ToolCall", { seq: 3, ...post }),
  item("ToolResult", { seq: 4, ...post }),
  item("AgentMessage", { seq: 5, createdAt: at + hour, turnId: "p", text: "Logged.", body: log }),
];
const again = { workStartedAt: at + 2 * hour, workFinishedAt: at + 2 * hour + 10_000, retracted: "em dash" };
const redo = { createdAt: at + 2 * hour, turnId: "d", body: again };
const redone = [
  item("AgentMessage", { seq: 21, ...redo, variant: "narration", text: "Draft." }),
  item("AgentMessage", { seq: 22, ...redo, text: "Redone." }),
];
function drafted(seq: number, start: number, reply: string, body: object = {}) {
  const rows = wake(seq, start, reply, body);
  const draft = { seq: seq + 5, createdAt: start, turnId: `t${seq}`, text: "Draft.", body: { retracted: "em dash" } };
  return [...rows.slice(0, -1), item("AgentMessage", { ...draft, variant: "narration" }), rows.at(-1)!];
}
const startedAt = Date.now() - 5000;
const step = item("ToolCall", { seq: 40, createdAt: startedAt, tool: "execute", callId: "c", body: {} });
const running = { shown: ".work-working", live: { startedAt, activity: [{ item: step }] } };

type View = {
  shown?: string;
  live?: object;
  ends?: object;
  approvals?: unknown[];
  session?: CoreSession;
  later?: unknown[];
  stop?: boolean;
};

async function workBlocks(loaded: unknown[], view: View = {}) {
  const items = [...loaded];
  const { shown = "details.work", live, ends, approvals = [], session, later = [], stop } = view;
  const run = { status: "running", alive: true, attempt: 1, result: null, ...live };
  const h = await harness({
    path: `/s/${SESSION.id}`,
    session,
    listSessions: [session ?? SESSION],
    items,
    approvals: () => approvals,
    api: (path) => {
      if (!live) return undefined;
      if (path.includes("/api/runs/active")) return Response.json({ runId: "r1", run, queued: [] });
      if (path.startsWith("/api/runs/r1/events")) throw new TypeError("no sse");
      if (path === "/api/runs/r1/signal") return Response.json({ ok: true });
      return path === "/api/runs/r1" ? Response.json(run) : undefined;
    },
  });
  h.releaseSessions();
  await h.boot();
  await h.sessionsReady();
  for (let i = 0; i < 300 && !document.querySelector(shown); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  const first = document.querySelector(shown);
  items.push(...later);
  Object.assign(run, ends);
  if (later.length) h.visibleConversation().onDelivery(SESSION.threadRef);
  if (stop) await h.visibleConversation().stopLiveRun();
  const drawn = () => first?.textContent!.includes(stop ? "Stopping" : "30s");
  const settled = () => (ends ? document.querySelector(".composer-error") : drawn());
  for (let i = 0; (ends || later.length || stop) && i < 600 && !settled(); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  const kept = first?.isConnected;
  const indicators = "details.work, .stopped-work, .stopped-head[role=status]";
  const blocks = [...document.querySelectorAll<HTMLDetailsElement>(indicators)].map((block) => {
    const row = block.closest(".assistant-row") ?? block;
    const parts = ".retracted-reply .thinking-title, .streaming-text qm-markdown, .slack-reaction";
    const said = [...row.querySelectorAll<Element & { content?: string }>(parts)];
    return {
      open: block.open,
      label: (block.querySelector("summary") ?? block).textContent!.trim(),
      tools: block.querySelectorAll(".tool-expandable").length,
      reply: said.map((text) => text.content ?? text.textContent).join(" ") || undefined,
    };
  });
  await h.close();
  assert.ok(kept, `${shown} did not render, or was redrawn instead of updated in place`);
  return blocks;
}

test("work with nothing shown in between is one block that counts each wake's own time", async () => {
  const wakes = [...opening, ...wake(10, at + hour), ...wake(20, at + 2 * hour)];
  assert.deepEqual(await workBlocks(wakes, { later: wake(30, at + 3 * hour) }), [
    { open: false, label: "Worked for 30s", tools: 6, reply: undefined },
  ]);
  assert.deepEqual(await workBlocks([...wakes, ...wake(30, at + 3 * hour, "Both halves are up.")]), [
    { open: false, label: "Worked for 30s", tools: 6, reply: "Both halves are up." },
  ]);
  const approval = { requestId: "a1", command: "ls t10", reason: "requires approval" };
  assert.deepEqual(await workBlocks(wakes, { shown: ".ac-card", approvals: [approval] }), [
    { open: true, label: "Worked for 20s", tools: 4, reply: undefined },
  ]);
  const failed = { status: "failed", result: { status: "error", reason: "boom" } };
  for (const view of [running, { ...running, ends: failed }])
    assert.deepEqual(
      (await workBlocks(wakes, view)).map((block) => block.tools),
      [5],
    );
  for (const [stop, head] of [
    [false, "Thinking"],
    [true, "Stopping"],
  ] as const)
    assert.deepEqual(
      (await workBlocks(wakes, { ...running, live: { startedAt }, stop })).map((block) => block.label.slice(0, 8)),
      [head],
    );
  const up = [item("ToolCall", { ...post, seq: 41 }), item("ToolResult", { ...post, seq: 42 })];
  const posting = { startedAt, activity: up.map((sent) => ({ item: sent })) };
  assert.deepEqual(
    (await workBlocks(wakes, { ...running, live: posting })).map((block) => block.label.slice(0, 11)),
    ["Working for"],
  );
  assert.deepEqual(
    (await workBlocks([...posted, ...wake(10, at + 2 * hour)])).map((block) => block.label),
    ["Worked for 10s"],
  );
  await workBlocks(posted, { live: { startedAt }, shown: ".work-prestep" });
  assert.deepEqual(
    (await workBlocks([...wakes.slice(0, -8), ...redone])).map((block) => [block.label, block.reply]),
    [["Worked for 10s", "Retracted: em dash Redone."]],
  );
  const replaced = drafted(10, at + hour, "First half is up.");
  const rewrite = wake(20, at + 2 * hour, "Both halves are up.", { supersedes: [17] });
  assert.deepEqual(await workBlocks([...opening, ...replaced, ...rewrite]), [
    { open: false, label: "Worked for 20s", tools: 4, reply: "Retracted: em dash Both halves are up." },
  ]);
  const stopped = [...wakes.slice(0, -8), ...wake(20, at + 2 * hour, "", { stopped: true })];
  assert.deepEqual(await workBlocks(stopped, { shown: ".stopped-work" }), [
    { open: false, label: "You stopped after 20s", tools: 5, reply: undefined },
  ]);
});

test("where a reply's work is drawn under its text, later work joins it there", async () => {
  const session = { ...SESSION, type: "channel" as const, createdAt: 1, surface: "slack", canContinue: false };
  const ada = { personaId: "ada" };
  const first = [...opening, ...wake(10, at + hour, "First half is up.", ada)];
  const thread = [...first, ...[2, 3].flatMap((n) => wake(n * 10, at + n * hour, "", ada))];
  const eyes = '[Slack reaction] Pete reacted with :eyes: on your message: "*First* half".';
  const reaction = item("UserMessage", { seq: 38, createdAt: at + 4 * hour, turnId: "r", text: eyes });
  assert.deepEqual(await workBlocks([...thread, reaction], { session }), [
    { open: false, label: "Worked for 30s", tools: 6, reply: "First half is up. 👀1" },
  ]);
  const said = [
    item("SteeringMessage", { seq: 2, createdAt: at + hour, turnId: "t2", text: "Tests too." }),
    item("AgentMessage", { seq: 3, createdAt: at + hour, turnId: "t2", text: "No steps.", body: log }),
  ];
  const bot = { personaId: undefined };
  assert.deepEqual(
    (await workBlocks([...opening, ...said, ...wake(20, at + 2 * hour, "", bot)], { session })).map(
      (block) => block.label,
    ),
    ["Worked for 10s"],
  );
  assert.deepEqual(
    (await workBlocks([...opening, ...said], { session, live: { startedAt }, shown: ".work-prestep" })).map(
      (block) => block.reply,
    ),
    ["No steps."],
  );
  assert.deepEqual(
    (await workBlocks([...opening, ...redone], { ...running, session })).map((block) => block.reply),
    ["Retracted: em dash Redone."],
  );
  assert.deepEqual(
    (await workBlocks([...first, ...drafted(20, at + 2 * hour, "[[react:eyes]]", ada)], { session })).map((block) => [
      block.label,
      block.reply,
    ]),
    [["Worked for 20s", "First half is up. Retracted: em dash"]],
  );
  const live = [...opening, ...wake(10, at + hour, "First half is up.", bot), ...wake(20, at + 2 * hour, "", bot)];
  const typing = { ...running.live, partial: "Second half next." };
  assert.deepEqual(
    (await workBlocks(live, { ...running, live: typing, session })).map((block) => [block.tools, block.reply]),
    [[5, "First half is up. Second half next."]],
  );
  const halted = [
    ...wake(20, at + 2 * hour, "Second half.", { ...ada, stopped: true }),
    ...wake(30, at + 3 * hour, "", ada),
  ];
  assert.deepEqual(
    (await workBlocks([...first, ...halted], { session, shown: ".stopped-work" })).map((block) => block.label),
    ["Worked for 10s", "You stopped after 10s", "Worked for 10s"],
  );
  const rewrite = wake(20, at + 2 * hour, "Both halves are up.", { ...ada, supersedes: [17] });
  assert.deepEqual(await workBlocks([...first, ...rewrite], { session }), [
    { open: false, label: "Worked for 10s", tools: 2, reply: undefined },
    { open: false, label: "Worked for 10s", tools: 2, reply: "Both halves are up." },
  ]);
});
