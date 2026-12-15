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
  const submitted: any[] = [];
  const core = {
    submitTurn: async (body: any) => (submitted.push(body), results.submit),
    waitRun: async (runId: string) => {
      pinnedDuringWait.push(flow.inFlightRuns.has(runId));
      return results.wait;
    },
    ackRunDelivery: async (runId: string) => void events.push(`ack:${runId}`),
  } as unknown as SlackCoreClient;
  const flow = createTurnFlow(core, "slack");
  const directory = {
    classifyActor: async () => ({ externalId: "U1", displayName: "Alice" }),
    classifyUserCached: async () => ({ actor: { externalId: "U1", displayName: "Alice" } }),
  } as never;
  const approvals = createApprovals({ core, flow, directory, threads: createThreadTracker() });
  const handlers: Array<{ pattern: RegExp; handler: ActionHandler }> = [];
  approvals.registerActions({ action: (pattern, handler) => void handlers.push({ pattern, handler }) });
  const card = { requestId: "req-1", command: "rm -rf /tmp/x", reason: "destructive", grantCovers: "Example / files" };
  approvals.rememberSlackApprovals([card], {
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
      postMessage: async (body: any) => (events.push(`post:${String(body?.text ?? "")}`), { ok: true, ts: "9.9" }),
      postEphemeral: async () => ({ ok: true }),
    },
  };
  const click = async (action: Record<string, unknown>, picked?: string): Promise<void> => {
    const state = { values: { b: { hilo_scope: { selected_option: { value: `${picked}:req-1` } } } } };
    await handlers[0]!.handler({
      ack: async () => {},
      body: { user: { id: "U1" }, channel: { id: "D1" }, message: { ts: "1.0" }, ...(picked ? { state } : {}) },
      action,
      client,
    });
  };
  const clickApprove = (): Promise<void> => click({ action_id: "hilo_allow_once", value: "req-1" });
  return { core, flow, client, updates, events, submitted, pinnedDuringWait, click, clickApprove };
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

test("a quarantined refusal that leaves the approval with core puts the buttons back and is still acked", async () => {
  const wait = { status: "refused", refusalKind: "security_quarantine", reason: "quarantined" } as const;
  const f = fixture({ submit: { status: "queued", runId: "R9" }, wait });
  let reads = 0;
  f.core.getApproval = async () => (reads++ ? ({ requestId: "req-1" } as never) : Promise.reject(new Error("down")));
  await f.clickApprove();
  assert.match(f.updates.at(-1).text, /the approval is still pending/);
  assert.ok(f.events.indexOf("ack:R9") > f.events.findIndex((e) => /still pending/.test(e)));
});

test("an approved resume that succeeds leaves no pin behind, and its reply is a new message under the settled card", async () => {
  const f = fixture({
    submit: { status: "queued", runId: "R2" },
    wait: { status: "ok", reply: "done" },
  });
  await f.clickApprove();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.flow.inFlightRuns.has("R2"), false);
  assert.deepEqual(
    f.events.filter((e) => !e.startsWith("ack:")),
    ["card:⏳ Allowing once…\n> rm -rf /tmp/x", "card:✅ Allowed once\n> rm -rf /tmp/x", "post:done"],
    "the card settles once core accepts the decision and is never rewritten into the reply",
  );
});

test("choosing how long an approval lasts only redraws the card; the confirm button then grants what it says", async () => {
  const f = fixture({ submit: { status: "queued", runId: "R6" }, wait: { status: "ok", reply: "" } });
  await f.click({ action_id: "hilo_scope", selected_option: { value: "always:req-1" } });
  assert.equal(f.submitted.length, 0, "choosing a scope decides nothing");
  assert.deepEqual(
    f.updates[0].blocks.at(-1).elements.map((e: any) => [e.text.text, e.action_id]),
    [
      ["Allow always", "hilo_allow_always"],
      ["Deny", "hilo_deny"],
    ],
  );
  await f.click({ action_id: "hilo_allow_always", value: "req-1" }, "always");
  assert.deepEqual(f.submitted[0].approval, { requestId: "req-1", approved: true, scope: "always" });
  const receipt = "✅ Allowed always\n> rm -rf /tmp/x";
  assert.deepEqual(
    f.updates.slice(-2).map((update) => update.text),
    [receipt, `${receipt}\n\`Example / files\` won't ask again in any conversation. Revoke in Settings on the web.`],
    "the card says what the grant covers only once core has run the turn that records it",
  );
});

test("a reply that cannot be posted leaves the decision on the card", async () => {
  const f = fixture({ submit: { status: "queued", runId: "R8" }, wait: { status: "ok", reply: "done" } });
  f.client.chat.postMessage = () => Promise.reject(new Error("channel_not_found"));
  await f.clickApprove();
  assert.match(f.updates.at(-1).text, /^✅ Allowed once\n> rm -rf \/tmp\/x\n⚠️ /);
});

test("when the choice and the button disagree, the narrower grant is sent", async () => {
  for (const [button, picked, sent] of [
    ["hilo_allow_always", "once", "once"],
    ["hilo_allow_once", "always", "once"],
    ["hilo_allow_always", "session", "session"],
  ]) {
    const f = fixture({ submit: { status: "queued", runId: "R7" }, wait: { status: "ok", reply: "" } });
    await f.click({ action_id: button, value: "req-1" }, picked);
    assert.equal(f.submitted[0].approval.scope, sent);
    assert.match(f.updates.at(-1).text, sent === "once" ? /^✅ Allowed once\n/ : /^✅ Allowed for this conversation\n/);
  }
});

test("an approved resume that ends without a reply settles the card and posts nothing", async () => {
  for (const surfaceTools of [true, false]) {
    const wait = { status: "ok", reply: "", ...(surfaceTools ? {} : { stopped: true }) } as const;
    const f = fixture({ submit: { status: "queued", runId: "R3" }, wait }, surfaceTools);
    await f.clickApprove();
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(String(f.updates.at(-1)?.text ?? ""), /^✅ Allowed once/);
    assert.deepEqual(
      f.events.filter((e) => e.startsWith("post:")),
      [],
    );
  }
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
