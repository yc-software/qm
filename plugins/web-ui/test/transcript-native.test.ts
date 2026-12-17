import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, runInContext } from "node:vm";
import { IOS_BUNDLES, iosBundle } from "../scripts/ios-bundles.ts";

test("the iOS app ships the current web transcript builder, and it runs without browser globals", async () => {
  const code = await readFile(IOS_BUNDLES.transcript.path, "utf8");
  assert.equal(code, await iosBundle("transcript"), "run node plugins/web-ui/scripts/ios-bundles.ts");
  const context = createContext({});
  runInContext(code, context);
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
  ];
  const rows = JSON.parse(runInContext(`transcript.rows(${JSON.stringify(JSON.stringify(items))}, true)`, context));
  assert.deepEqual(
    rows.map((row: Record<string, unknown>) => [row.kind, row.seq, row.text, row.seconds, row.earlier, row.reactions]),
    [
      ["user", 1, "hi [@Ada](qm-mention:Ada) 🎉", undefined, undefined, []],
      ["assistant", 3, "New", 3725, ["Old"], [{ emoji: "👍", people: ["Ada"] }]],
      ["assistant", 7, "Second", undefined, ["First"], []],
      ["status", 8, "Held", undefined, undefined, undefined],
    ],
  );
  const search = { call: { kind: "ToolCall", tool: "execute", body: { command: "rg foo src" } }, result: null };
  assert.deepEqual(
    JSON.parse(runInContext(`transcript.tool(${JSON.stringify(JSON.stringify(search))}, "working")`, context)),
    {
      label: "Searching for foo in src",
      icon: "search",
      state: "running",
    },
  );
});
