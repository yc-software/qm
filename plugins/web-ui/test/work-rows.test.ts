import assert from "node:assert/strict";
import { test } from "node:test";
import { harness, SESSION } from "./deep-link-boot-fixture.ts";
import { item } from "./item-fixture.ts";

const at = Date.now() - 86_400_000;
const hour = 3_600_000;
const opening = [
  item("UserMessage", { seq: 0, createdAt: at, text: "Build both halves" }),
  item("AgentMessage", { seq: 1, createdAt: at + 1000, text: "Building." }),
];

function wake(seq: number, start: number, reply = "") {
  const turnId = `t${seq}`;
  const tool = (n: number, name: string, body: Record<string, unknown>) => [
    item("ToolCall", { seq: seq + n, createdAt: start, turnId, tool: name, callId: `c${seq + n}`, body }),
    item("ToolResult", { seq: seq + n + 1, createdAt: start, turnId, tool: name, callId: `c${seq + n}`, body }),
  ];
  const timing = { workStartedAt: start, workFinishedAt: start + 10_000, personaId: turnId };
  return [
    item("UserMessage", { seq, createdAt: start, turnId, text: "A delegated task finished.", hidden: true }),
    ...tool(1, "execute", { command: `ls ${turnId}` }),
    ...tool(3, "execute", { command: "pwd" }),
    ...(reply ? [] : tool(5, "finish_silently", { silent: true })),
    item("AgentMessage", { seq: seq + 7, createdAt: start + 10_000, turnId, text: reply, body: timing }),
  ];
}

async function workBlocks(items: unknown[], shown = "details.work", live?: object, approvals: unknown[] = []) {
  const run = { status: "running", alive: true, attempt: 1, result: null, ...live };
  const h = await harness({
    path: `/s/${SESSION.id}`,
    listSessions: [SESSION],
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
  assert.ok(document.querySelector(shown), `${shown} did not render`);
  const blocks = [...document.querySelectorAll<HTMLDetailsElement>("details.work")].map((block) => ({
    open: block.open,
    label: block.querySelector(".work-head")!.textContent!.trim(),
    tools: block.querySelectorAll(".tool-expandable").length,
    reply: block.closest(".assistant-row")!.querySelector<Element & { content?: string }>(".streaming-text qm-markdown")
      ?.content,
  }));
  await h.close();
  return blocks;
}

test("work with nothing shown in between is one block that counts each wake's own time", async () => {
  const wakes = [...opening, ...wake(10, at + hour), ...wake(20, at + 2 * hour)];
  assert.deepEqual(await workBlocks([...wakes, ...wake(30, at + 3 * hour)]), [
    { open: false, label: "Worked for 30s", tools: 6, reply: undefined },
  ]);
  assert.deepEqual(await workBlocks([...wakes, ...wake(30, at + 3 * hour, "Both halves are up.")]), [
    { open: false, label: "Worked for 30s", tools: 6, reply: "Both halves are up." },
  ]);
  const approval = { requestId: "a1", command: "ls t10", reason: "requires approval" };
  assert.deepEqual(await workBlocks(wakes, ".ac-card", undefined, [approval]), [
    { open: true, label: "Worked for 20s", tools: 4, reply: undefined },
  ]);
  const startedAt = Date.now() - 5000;
  const step = item("ToolCall", { seq: 40, createdAt: startedAt, tool: "execute", callId: "c", body: {} });
  const live = await workBlocks(wakes, ".work-working", { startedAt, activity: [{ item: step }] });
  assert.deepEqual(
    live.map((block) => block.tools),
    [5],
  );
});
