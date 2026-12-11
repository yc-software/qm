import assert from "node:assert/strict";
import test from "node:test";
import { createApprovals } from "../src/slack/approvals.ts";
import { createTurnFlow } from "../src/surfaces/turn-flow.ts";
import { createThreadTracker } from "../src/slack/lib.ts";
import type { SlackCoreClient } from "../src/api/slack-core-client.ts";
import type { TurnResult } from "../src/types.ts";

type ActionHandler = (args: any) => Promise<void>;

function fixture(results: { submit: TurnResult; wait: TurnResult | null }, surfaceTools = false) {
  const pinnedDuringWait: boolean[] = [];
  const events: string[] = [];
  const core = {
    submitTurn: async () => results.submit,
    waitRun: async (runId: string) => {
      pinnedDuringWait.push(flow.inFlightRuns.has(runId));
      return results.wait;
    },
    ackRunDelivery: async (runId: string) => void events.push(`ack:${runId}`),
    reportRunEditRef: async (runId: string, ts: string) => void events.push(`edit:${runId}:${ts}`),
  } as unknown as SlackCoreClient;
  const flow = createTurnFlow(core, "slack");
  const directory = {
    classifyActor: async () => ({ externalId: "U1", displayName: "Alice" }),
    classifyUserCached: async () => ({ actor: { externalId: "U1", displayName: "Alice" } }),
  } as never;
  const approvals = createApprovals({ core, flow, directory, threads: createThreadTracker() });
  const handlers: Array<{ pattern: RegExp; handler: ActionHandler }> = [];
  approvals.registerActions({ action: (pattern, handler) => void handlers.push({ pattern, handler }) });
  approvals.rememberSlackApprovals([{ requestId: "req-1", command: "rm -rf /tmp/x", reason: "destructive" }], {
    requesterId: "U1",
    channel: "D1",
    approvalChannel: "D1",
    threadOnly: false,
    turn: {
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef: "dm:D1", audience: [{ externalId: "U1" }] },
      deliveryTarget: "D1",
      text: "please run it",
      ...(surfaceTools ? { surfaceTools } : {}),
    },
  });
  const updates: any[] = [];
  const client = {
    chat: {
      update: async (body: any) => {
        updates.push(body);
        events.push(`card:${String(body?.text ?? "")}`);
      },
      postMessage: async () => ({ ok: true, ts: "9.9" }),
      postEphemeral: async () => ({ ok: true }),
    },
  };
  const clickApprove = async (respond?: (message: any) => Promise<void>): Promise<void> => {
    const hilo = handlers.find((h) => h.pattern.test("hilo_allow_once"))!;
    await hilo.handler({
      ack: async () => {},
      body: { user: { id: "U1" }, channel: { id: "D1" }, message: { ts: "1.0" } },
      action: { action_id: "hilo_allow_once", value: "req-1" },
      client,
      respond,
    });
  };
  return { flow, updates, events, pinnedDuringWait, clickApprove };
}

test("an approved resume that comes back security-quarantined acks the delivery after the card conveys it", async () => {
  const f = fixture({
    submit: { status: "queued", runId: "R1" },
    wait: { status: "refused", refusalKind: "security_quarantine", reason: "quarantined" },
  });
  await f.clickApprove();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.pinnedDuringWait, [true], "the run is pinned while the approval handler waits on it");
  const cardIndex = f.events.findIndex((e) => /can't continue/.test(e));
  const ackIndex = f.events.indexOf("ack:R1");
  assert.notEqual(cardIndex, -1, "the card conveys the refusal");
  assert.notEqual(ackIndex, -1, "the delivery row is acked so the poller does not re-post the notice");
  assert.ok(ackIndex > cardIndex, "the ack lands only after the card conveys the refusal (post-then-ack)");
  assert.equal(f.flow.inFlightRuns.has("R1"), false, "the pin is released, so nothing leaks until restart");
});

test("an approved resume that succeeds leaves no pin behind either", async () => {
  const f = fixture({
    submit: { status: "queued", runId: "R2" },
    wait: { status: "ok", reply: "done" },
  });
  await f.clickApprove();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.flow.inFlightRuns.has("R2"), false);
  assert.match(String(f.updates.at(-1)?.text ?? ""), /done/);
  assert.ok(f.events.includes("edit:R2:1.0"), "the run may replace the card with its reply");
});

test("a click is acknowledged on the card through its response URL, ahead of the bot's other Slack calls", async () => {
  const f = fixture({ submit: { status: "queued", runId: "R5" }, wait: { status: "ok", reply: "done" } });
  const viaResponseUrl: any[] = [];
  await f.clickApprove(async (message) => void viaResponseUrl.push([message.replace_original, f.updates.length]));
  assert.deepEqual(viaResponseUrl, [[true, 0]]);
});

test("an approved resume that speaks through surface tools keeps its card as the decision", async () => {
  const f = fixture({ submit: { status: "queued", runId: "R4" }, wait: { status: "ok", reply: "" } }, true);
  await f.clickApprove();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    f.events.filter((e) => e.startsWith("edit:")),
    [],
    "a post from the run must not replace the card, which the handler rewrites to the decision afterwards",
  );
  assert.match(String(f.updates.at(-1)?.text ?? ""), /allowed/i);
});

test("an approved resume that is stopped before replying settles the card without a stopped note", async () => {
  const f = fixture({
    submit: { status: "queued", runId: "R3" },
    wait: { status: "ok", reply: "", stopped: true },
  });
  await f.clickApprove();
  await new Promise((resolve) => setImmediate(resolve));
  const last = String(f.updates.at(-1)?.text ?? "");
  assert.match(last, /allowed/i);
  assert.equal(
    f.updates.some((u) => /Stopped\.|\(no response\)/.test(String(u?.text ?? ""))),
    false,
  );
});

test("a recovered approval for a web-started turn settles on its card and posts nothing elsewhere", async () => {
  const threadRef = "web:U1:7c1d2f4e-0b7a-4a51-9d0e-3f5c2b8a6e10";
  const core = {
    getApproval: async () => ({
      command: "deploy",
      reason: "needs approval",
      request: {
        surface: "web",
        actor: { externalId: "U1" },
        conversation: { kind: "dm", threadRef },
        deliveryTarget: threadRef,
        text: "ship it",
      },
    }),
    submitTurn: async () => ({ status: "queued", runId: "R9" }),
    waitRun: async () => ({ status: "ok", reply: "shipped" }),
    ackRunDelivery: async () => {},
    reportRunEditRef: async () => {},
  } as unknown as SlackCoreClient;
  const directory = { classifyActor: async () => ({ externalId: "U1", displayName: "Alice" }) } as never;
  const approvals = createApprovals({
    core,
    flow: createTurnFlow(core, "slack"),
    directory,
    threads: createThreadTracker(),
  });
  const handlers: Array<{ pattern: RegExp; handler: ActionHandler }> = [];
  approvals.registerActions({ action: (pattern, handler) => void handlers.push({ pattern, handler }) });
  const calls: Array<[string, any]> = [];
  const record = (name: string) => async (body: any) => (calls.push([name, body]), { ok: true, ts: "9.9" });
  const client = {
    chat: { update: record("update"), postMessage: record("post"), postEphemeral: record("ephemeral") },
  };
  const click = async (actionId: string, requestId: string) => {
    calls.length = 0;
    await handlers
      .find((h) => h.pattern.test(actionId))!
      .handler({
        ack: async () => {},
        body: { user: { id: "U1" }, channel: { id: "D1" }, message: { ts: "1.0" } },
        action: { action_id: actionId, value: requestId },
        client,
      });
    assert.deepEqual(
      calls.map(([name, body]) => [name, body.channel]),
      calls.map(([name]) => [name, "D1"]),
    );
    assert.equal(
      calls.some(([name]) => name === "post"),
      false,
    );
    assert.doesNotMatch(JSON.stringify(calls), /went wrong/);
  };
  await click("hilo_allow_once", "req-9");
  assert.match(JSON.stringify(calls.at(-1)?.[1]), /Results will return to the original conversation\./);
  await click("hilo_deny", "req-10");
  assert.match(JSON.stringify(calls.at(-1)?.[1]), /denied/i);
});
