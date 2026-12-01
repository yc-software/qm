import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { settle } from "./support/settle.ts";
import type { Agent } from "../src/agent/agent.ts";
import { ambientActorId } from "../src/resolution/ambient-wake.ts";
import { slackSurfaceOrigin } from "../src/surfaces/slack/adapter.ts";
import { BOT_STARTED_HELPER_REFUSAL } from "../src/sessions/session-syscalls.ts";
import { createSurfaceToolDeps } from "../src/surfaces/surface-tools.ts";

test("a trigger bot's ambient wake opens a helper that reports back; any other bot's wake gets the bot refusal", async () => {
  const seen: string[] = [];
  const agent: Agent = {
    async runTurn(turn) {
      const tools = turn.tools.sessionSyscalls!;
      if (turn.session.parentSessionId) return { reply: "approval looks fine", modelCalls: 1 };
      if (turn.session.threadRef.endsWith(":trigger") && seen.length) seen.push((await tools.receive!(0))[0]!.text);
      else seen.push(await tools.open({ task: "review" }).then((o) => (o.ok ? o.sessionId : o.message), String));
      return { reply: "done", modelCalls: 1 };
    },
  };
  const built = buildApp(testConfig({ workers: 1 }), { agent });
  built.runtime.start();
  const wake = (suffix: string, marks: { botActor: true; botTrigger?: true }) =>
    built.app
      .turn({
        surface: "slack",
        surfaceOrigin: slackSurfaceOrigin({ accountId: "default", teamId: "T1", userId: "U0" }),
        actor: { externalId: ambientActorId() },
        conversation: { kind: "channel", threadRef: `slack:C1:ambient:${suffix}`, channelRef: "C1", audience: [] },
        text: "approval request",
        origin: { kind: "automation" },
        async: true,
        ...marks,
      })
      .then((queued) => built.runs.waitFor(queued.runId!, 60_000));
  await wake("trigger", { botActor: true, botTrigger: true });
  await settle(async () => seen.length > 1);
  assert.match(seen[1]!, /<content>approval looks fine<\/content>/, seen[0]);
  await wake("other", { botActor: true });
  await settle(async () => seen.length > 2);
  assert.equal(seen[2], BOT_STARTED_HELPER_REFUSAL);
  await built.runtime.stop();
});

test("channel guidance lists recent bot authors missing from the ledger, by their exact stored names", async () => {
  const posts = [["Notice Bot"], ["notice bot"], ["Status Bot"], ["Alice", false], ["qm", true, true], ["Deploy"]];
  const deps = createSurfaceToolDeps({
    deps: {
      channelPolicy: { get: async () => ({ orders: "", bots: { "status bot": { mode: "action" } } }) },
      surfaceCache: {
        readMessages: async () => posts.map(([authorName, bot = true, self]) => ({ authorName, bot, self })),
      },
      surfaces: new Map([["slack", { kind: "slack", capabilities: { mirrored: true }, containerOf: String }]]),
    },
    input: { surface: "slack", surfaceTools: true, origin: { kind: "human" } },
    actor: { id: "U1" },
    conversation: { kind: "channel", channelRef: "C1", audience: [] },
    session: { id: "s1" },
    scopeId: "channel:C1",
    defaultDestination: { type: "slack", target: "C1", audienceScopeId: "channel:C1" },
  } as never)!;
  assert.deepEqual(
    ((await deps.getStandingOrder({ unlistedBots: true })) as { unlistedBots?: string[] }).unlistedBots,
    ["Notice Bot", "Deploy"],
  );
});
