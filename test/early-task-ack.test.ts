import "./support/auto-fake-sprites.ts";
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import * as mockAgent from "./support/mock-agent.ts";
import { testConfig } from "./support/test-config.ts";
import type { TurnRequest } from "../src/types.ts";
import type { AgentTurnInput } from "../src/agent/agent.ts";

let exercise: (turn: AgentTurnInput) => Promise<void>;
mock.module("./support/mock-agent.ts", {
  namedExports: {
    ...mockAgent,
    createMockAgent: () => {
      const agent = mockAgent.createMockAgent();
      agent.runTurn = async (turn) => {
        await exercise(turn);
        return { reply: "Done" };
      };
      return agent;
    },
  },
});
const { buildApp } = await import("./support/build-app.ts");

for (const scenario of [
  { name: "human DM", enabled: true },
  { name: "channel", enabled: false, conversation: { kind: "channel", channelRef: "C1" } },
  { name: "group DM", enabled: false, conversation: { kind: "group", channelRef: "G1", isMpim: true } },
  { name: "automation", enabled: false, origin: { kind: "automation" } },
  { name: "bot", enabled: false, botActor: true },
] as const) {
  test(`queued ${scenario.name} closes acknowledgement at tool start=${scenario.enabled}`, async () => {
    const built = buildApp(testConfig({ workers: 1 }));
    let release!: () => void;
    let started!: () => void;
    const block = new Promise<void>((r) => {
      release = r;
    });
    const ready = new Promise<void>((r) => {
      started = r;
    });
    exercise = async (turn) => {
      turn.onTextBlockStart?.();
      turn.onDelta?.("Building the website now.");
      turn.onToolCallStart?.("execute");
      started();
      await block;
    };
    built.runtime.start();
    try {
      const request: TurnRequest = {
        surface: "slack",
        origin: { kind: "human" },
        actor: { externalId: "U1" },
        ...scenario,
        conversation: {
          kind: "dm",
          threadRef: `early-${scenario.name}`,
          ...("conversation" in scenario ? scenario.conversation : {}),
        },
        text: "Build a website",
        async: true,
      };
      const queued = await built.app.turn(request);
      await ready;
      const run = await built.app.getRun(queued.runId!);
      if (scenario.enabled) assert.equal(run?.firstBlock, "Building the website now.");
      assert.equal(run?.firstBlockClosed === true, scenario.enabled);
      release();
      await built.runs.waitFor(queued.runId!, 5000);
    } finally {
      release();
      await built.runtime.stop();
    }
  });
}

test("a surface-tool channel turn's text before a tool call is never posted", async () => {
  const built = buildApp(testConfig({ workers: 1 }));
  exercise = async (turn) => {
    turn.onTextBlockStart?.();
    turn.onDelta?.("Need to run this via a subagent.");
    turn.onToolCallStart?.("execute");
    await turn.emit({ kind: "ToolCall", tool: "execute", callId: "exec-1", body: { command: "true" } });
    await turn.tools.post("Done");
  };
  built.runtime.start();
  try {
    const queued = await built.app.turn({
      surface: "slack",
      origin: { kind: "human" },
      actor: { externalId: "U1" },
      conversation: { kind: "channel", threadRef: "surface-channel", channelRef: "C1" },
      text: "Build a website",
      surfaceTools: true,
      addressed: true,
      deliveryTarget: "slack:C1:100.1",
      async: true,
    });
    await built.runs.waitFor(queued.runId!, 5000);
    assert.deepEqual(
      (await built.deliveries.pending("slack")).map((delivery) => delivery.text),
      ["Done"],
    );
  } finally {
    await built.runtime.stop();
  }
});
