import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";
import { IOS_BUNDLES, iosBundle } from "../scripts/ios-bundles.ts";

function parseURL(raw: string) {
  const url = new URL(raw);
  const { origin, pathname, search, username, password } = url;
  return { origin, pathname, search, username, password, params: Object.fromEntries(url.searchParams) };
}

test("the iOS app ships the current web transcript builder, and it runs without browser globals", async () => {
  const code = await readFile(IOS_BUNDLES.transcript.path, "utf8");
  assert.equal(code, await iosBundle("transcript"), "run node plugins/web-ui/scripts/ios-bundles.ts");
  const context = createContext({ parseURL });
  runInContext(code, context);
  const call = (method: string, ...args: unknown[]) =>
    JSON.parse(runInContext(`transcript.${method}(${args.map((arg) => JSON.stringify(arg)).join(",")})`, context));
  const json = JSON.stringify;
  const items = [
    { kind: "UserMessage", seq: 1, createdAt: 0, turnId: "r1", text: "hi <@U1|Ada> :tada:", body: {} },
    { kind: "ToolCall", seq: 2, createdAt: 1_000, turnId: "r1", callId: "c", tool: "execute", body: {} },
    { kind: "AgentMessage", seq: 3, createdAt: 3_726_000, turnId: "r1", text: "Old [[react:eyes]]", body: {} },
    { kind: "Retraction", seq: 4, createdAt: 3_727_000, targetSeq: 3, body: { action: "edited", text: "New" } },
    {
      kind: "UserMessage",
      seq: 5,
      createdAt: 3_728_000,
      text: '[Slack reaction] Ada reacted with :+1: on your message: "New"',
      body: {},
    },
    { kind: "AgentMessage", seq: 6, createdAt: 3_729_000, text: "First", body: {} },
    { kind: "AgentMessage", seq: 7, createdAt: 3_730_000, text: "Second", body: { supersedes: [6] } },
    { kind: "Error", seq: 8, createdAt: 3_731_000, errorCode: "steer_withheld", text: "Held", body: {} },
    {
      kind: "Wake",
      seq: 9,
      createdAt: 3_732_000,
      body: {
        kind: "members_changed",
        action: "added",
        by: { id: "me", name: "Me" },
        members: [{ id: "b", name: "Bob" }],
      },
    },
    { kind: "UserMessage", seq: 10, createdAt: 3_740_000, turnId: "r2", text: "go", body: {} },
    { kind: "ToolCall", seq: 11, createdAt: 3_741_000, turnId: "r2", callId: "d", tool: "execute", body: {} },
    {
      kind: "ToolResult",
      seq: 12,
      createdAt: 3_742_000,
      turnId: "r2",
      callId: "d",
      tool: "card",
      body: { display: { kind: "link_slack" } },
    },
    {
      kind: "AgentMessage",
      seq: 13,
      createdAt: 3_743_000,
      turnId: "r2",
      text: "Use https://connect.composio.dev/link/lk_a",
      body: {},
    },
    { kind: "UserMessage", seq: 14, createdAt: 3_750_000, turnId: "r3", text: "x", body: {} },
    { kind: "ToolCall", seq: 15, createdAt: 3_751_000, turnId: "r3", callId: "e", tool: "execute", body: {} },
    { kind: "Stop", seq: 16, createdAt: 3_765_000, turnId: "r3", body: {} },
  ];
  const rows = call("rows", json(items), json({ slack: true, readOnly: false, user: "me", origin: "https://qm.test" }));
  assert.deepEqual(
    rows.map((row: Record<string, unknown>) => [
      row.kind,
      row.seq,
      row.text,
      row.worked ?? row.stoppedAfter,
      row.earlier,
    ]),
    [
      ["user", 1, "hi [@Ada](qm-mention:Ada) 🎉", undefined, undefined],
      ["assistant", 3, "New", "Worked for 1h 2m 5s", ["Old"]],
      ["assistant", 7, "Second", undefined, ["First"]],
      ["status", 8, "Held", undefined, undefined],
      ["status", 9, "You added Bob", undefined, undefined],
      ["user", 10, "go", undefined, undefined],
      ["assistant", 13, "Use", "Worked for 2s", []],
      ["user", 14, "x", undefined, undefined],
      ["assistant", 16, "", "You stopped after 14s", []],
    ],
  );
  assert.deepEqual(
    [rows[1].reactions, rows[6].setups, rows[6].connections],
    [
      [{ emoji: "👍", people: ["Ada"] }],
      [{ kind: "link_slack", toolkit: "", name: "", callId: "d" }],
      [{ service: "", title: "Connect your account", url: "https://connect.composio.dev/link/lk_a" }],
    ],
  );
  const goal = { objective: "Ship", status: "paused", floor: "1h", createdAt: 3_739_000 };
  assert.deepEqual(call("goalStrip", json(items), json(goal), false), {
    title: "Goal paused",
    objective: "Ship",
    worked: "16s worked · 1h floor",
    paused: true,
  });
  assert.equal(call("goalStrip", json(items), json({ ...goal, status: "complete" }), false), null);
  const peers = [
    { id: "a", depth: 0, state: "ready" },
    { id: "b", parentId: "a", depth: 1, state: "ready", control: "paused" },
    { id: "c", parentId: "b", depth: 2, state: "reserved" },
  ];
  assert.deepEqual(call("swarm", json({ id: "a", self: peers[0], peers })), {
    summary: "Swarm · 0 active · 2 paused",
    statuses: { a: "active", b: "paused", c: "paused" },
  });
  assert.equal(
    call("background", json({ jobs: [], watches: [], crons: [{ id: "k" }] })).crons[0].title,
    "Cron: scheduled task",
  );
  assert.equal(call("grants", "null").summary, "Loading…");
  const search = { call: { kind: "ToolCall", tool: "execute", body: { command: "rg foo src" } }, result: null };
  assert.deepEqual(call("tool", json(search), "working"), {
    label: "Searching for foo in src",
    icon: "search",
    state: "running",
  });
});
