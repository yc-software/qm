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

function wake(seq: number, start: number, reply = "", personaId = `t${seq}`) {
  const turnId = `t${seq}`;
  const tool = (n: number, name: string, body: Record<string, unknown>) => [
    item("ToolCall", { seq: seq + n, createdAt: start, turnId, tool: name, callId: `c${seq + n}`, body }),
    item("ToolResult", { seq: seq + n + 1, createdAt: start, turnId, tool: name, callId: `c${seq + n}`, body }),
  ];
  const timing = { workStartedAt: start, workFinishedAt: start + 10_000, personaId };
  return [
    item("UserMessage", { seq, createdAt: start, turnId, text: "A delegated task finished.", hidden: true }),
    ...tool(1, "execute", { command: `ls ${turnId}` }),
    ...tool(3, "execute", { command: "pwd" }),
    ...(reply ? [] : tool(5, "finish_silently", { silent: true })),
    item("AgentMessage", { seq: seq + 7, createdAt: start + 10_000, turnId, text: reply, body: timing }),
  ];
}

type View = { shown?: string; live?: object; approvals?: unknown[]; session?: CoreSession; later?: unknown[] };

async function workBlocks(loaded: unknown[], view: View = {}) {
  const items = [...loaded];
  const { shown = "details.work", live, approvals = [], session, later = [] } = view;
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
  if (later.length) h.visibleConversation().onDelivery(SESSION.threadRef);
  for (let i = 0; later.length && i < 300 && !first?.textContent!.includes("30s"); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  const kept = first?.isConnected;
  const blocks = [...document.querySelectorAll<HTMLDetailsElement>("details.work")].map((block) => {
    const row = block.closest(".assistant-row")!;
    const text = view.session ? row.previousElementSibling : row;
    return {
      open: block.open,
      label: block.querySelector(".work-head")!.textContent!.trim(),
      tools: block.querySelectorAll(".tool-expandable").length,
      reply: text?.querySelector<Element & { content?: string }>(".streaming-text qm-markdown")?.content,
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
  const startedAt = Date.now() - 5000;
  const step = item("ToolCall", { seq: 40, createdAt: startedAt, tool: "execute", callId: "c", body: {} });
  const live = await workBlocks(wakes, { shown: ".work-working", live: { startedAt, activity: [{ item: step }] } });
  assert.deepEqual(
    live.map((block) => block.tools),
    [5],
  );
});

test("where a reply's work is drawn under its text, later work joins it there", async () => {
  const session = { ...SESSION, type: "channel" as const, createdAt: 1, surface: "slack", canContinue: false };
  const after = [2, 3].flatMap((n) => wake(n * 10, at + n * hour, "", "ada"));
  const thread = [...opening, ...wake(10, at + hour, "First half is up.", "ada"), ...after];
  assert.deepEqual(await workBlocks(thread, { session }), [
    { open: false, label: "Worked for 30s", tools: 6, reply: "First half is up." },
  ]);
});
