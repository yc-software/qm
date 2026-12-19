import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { settle } from "./support/settle.ts";
import type { Agent } from "../src/agent/agent.ts";
import { ambientActorId } from "../src/resolution/ambient-wake.ts";
import { slackSurfaceOrigin } from "../src/surfaces/slack/adapter.ts";
import { AMBIENT_REACH_REFUSAL } from "../src/sessions/session-syscalls.ts";

test("an unprompted wake's helper runs in its channel and reports back, out of other wakes' reach", async () => {
  let helper = "";
  const seen: unknown[] = [];
  const agent: Agent = {
    async runTurn(turn) {
      const tools = turn.tools.sessionSyscalls!;
      if (turn.session.parentSessionId) return { reply: "memo found", modelCalls: 1 };
      if (!helper) {
        helper = await tools.open({ task: "find the memo" }).then((o) => (o.ok ? o.sessionId : o.message));
        const kids = await tools.read({});
        assert.ok(kids.ok && kids.mode === "children" && kids.children.some((c) => c.sessionId === helper));
        assert.match(await tools.liveSubagents!(), /find the memo/i);
      } else if (turn.session.threadRef.endsWith(":2"))
        seen.push(await tools.write({ target: helper, text: "stop" }), await tools.read({ target: helper }));
      else seen.push(...(await tools.receive!(0)).map((m) => m.text));
      return { reply: "done", modelCalls: 1 };
    },
  };
  const built = buildApp(testConfig({ workers: 1 }), { agent });
  built.runtime.start();
  const wake = (ts: string) =>
    built.app
      .turn({
        surface: "slack",
        surfaceOrigin: slackSurfaceOrigin({ accountId: "default", teamId: "T1", userId: "U0" }),
        actor: { externalId: ambientActorId() },
        conversation: { kind: "channel", threadRef: `slack:C1:ambient:${ts}`, channelRef: "C1", audience: [] },
        text: "a deal came up",
        origin: { kind: "automation" },
        async: true,
      })
      .then((queued) => built.runs.waitFor(queued.runId!, 60_000));
  await wake("1");
  await settle(async () => seen.length > 0);
  await wake("2");
  assert.match(String(seen[0]), /<content>memo found<\/content>/, helper);
  assert.deepEqual(
    seen.slice(1),
    [1, 2].map(() => ({ ok: false, message: AMBIENT_REACH_REFUSAL })),
  );
});

test("a trigger bot's unprompted wake starts a helper in its channel that keeps the bot marker", async () => {
  let helper = "";
  const reports: string[] = [];
  const agent: Agent = {
    async runTurn(turn) {
      const tools = turn.tools.sessionSyscalls!;
      if (turn.session.parentSessionId) return { reply: "post reviewed", modelCalls: 1 };
      if (!helper) helper = await tools.open({ task: "review the post" }).then((o) => (o.ok ? o.sessionId : o.message));
      else reports.push(...(await tools.receive!(0)).map((m) => m.text));
      return { reply: "done", modelCalls: 1 };
    },
  };
  const built = buildApp(testConfig({ workers: 1 }), { agent });
  built.runtime.start();
  const queued = await built.app.turn({
    surface: "slack",
    surfaceOrigin: slackSurfaceOrigin({ accountId: "default", teamId: "T1", userId: "U0" }),
    actor: { externalId: ambientActorId() },
    botActor: true,
    conversation: { kind: "channel", threadRef: "slack:C1:ambient:9", channelRef: "C1", audience: [] },
    text: "a launch post needs review",
    origin: { kind: "automation" },
    async: true,
  });
  await built.runs.waitFor(queued.runId!, 60_000);
  const child = await built.sessions.get(helper);
  assert.ok(child, helper);
  assert.equal(child.spawnMeta?.botActor, true);
  assert.equal(child.scopeId, "channel:C1");
  await settle(async () =>
    (await built.runs.list()).some((r) => r.sessionId === child.threadRef && r.status === "done"),
  );
  const run = (await built.runs.list()).find((r) => r.sessionId === child.threadRef)!;
  assert.equal(run.request.botActor, true);
  await built.runtime.stop();
});
