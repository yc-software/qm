import assert from "node:assert/strict";
import test from "node:test";
import { createApprovals } from "../src/slack/approvals.ts";
import { createTurnFlow } from "../src/surfaces/turn-flow.ts";
import { createThreadTracker } from "../src/slack/lib.ts";
import type { SlackCoreClient } from "../src/api/slack-core-client.ts";
import type { TurnResult } from "../src/types.ts";

type ActionHandler = (args: any) => Promise<void>;

function fixture(
  results: {
    submit: TurnResult;
    wait: TurnResult | null;
    held?: boolean;
    threadRef?: string;
    origin?: unknown;
    posted?: unknown[];
    hold?: (step: "lookup" | "update" | "notice") => Promise<void> | undefined;
  },
  surfaceTools = false,
) {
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
    getApproval: async () => {
      const asked = submitted.length;
      await results.hold?.("lookup");
      if (!asked) throw new Error("the click is answered from memory");
      return results.held ? { requestId: "req-1" } : null;
    },
  } as unknown as SlackCoreClient;
  const flow = createTurnFlow(core, "slack");
  const directory = {
    classifyActor: async () => ({ externalId: "U1", displayName: "Alice" }),
    classifyUserCached: async () => ({ actor: { externalId: "U1", displayName: "Alice" } }),
  } as never;
  const approvals = createApprovals({
    core,
    flow,
    directory,
    threads: createThreadTracker(),
    chatWebUrl: "https://qm.example/",
  });
  const handlers: Array<{ pattern: RegExp; handler: ActionHandler }> = [];
  approvals.registerActions({ action: (pattern, handler) => void handlers.push({ pattern, handler }) });
  const card = { requestId: "req-1", command: "rm -rf /tmp/x", reason: "destructive", grantCovers: "Example / files" };
  approvals.rememberSlackApprovals([{ ...card, grantCaution: "Example caution." }], {
    requesterId: "U1",
    channel: "D1",
    approvalChannel: "D1",
    threadOnly: false,
    turn: {
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef: results.threadRef ?? "dm:D1", audience: [{ externalId: "U1" }] },
      deliveryTarget: "D1",
      text: "please run it",
      ...(results.origin ? { origin: results.origin as never } : {}),
      ...(surfaceTools ? { surfaceTools } : {}),
    },
  });
  const updates: any[] = [];
  const posts: any[] = [];
  const client = {
    chat: {
      update: async (body: any) => {
        await results.hold?.("update");
        updates.push(body);
        events.push(`card:${String(body?.text ?? "")}`);
      },
      postMessage: async (body: any) => {
        posts.push(body);
        events.push(`post:${String(body?.text ?? "")}`);
        return { ok: true, ts: "9.9" };
      },
      postEphemeral: async () => (await results.hold?.("notice"), { ok: true }),
      delete: async () => void events.push("delete"),
    },
  };
  const click = async (action: Record<string, unknown>, picked?: string): Promise<void> => {
    const state = { values: { b: { hilo_scope: { selected_option: { value: `${picked}:req-1` } } } } };
    await handlers[0]!.handler({
      ack: async () => {},
      body: {
        user: { id: "U1" },
        channel: { id: "D1" },
        message: { ts: "1.0", blocks: results.posted },
        ...(picked ? { state } : {}),
      },
      action,
      client,
    });
  };
  const clickApprove = (): Promise<void> => click({ action_id: "hilo_allow_once", value: "req-1" });
  return { flow, client, updates, posts, events, submitted, pinnedDuringWait, click, clickApprove };
}

test("an approved resume that comes back security-quarantined acks the delivery after the card conveys it", async () => {
  for (const origin of [undefined, { kind: "automation", destination: { type: "slack", target: "C9" } }]) {
    const f = fixture({
      submit: { status: "queued", runId: "R1" },
      wait: { status: "refused", refusalKind: "security_quarantine", reason: "quarantined" },
      origin,
    });
    await f.clickApprove();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(f.pinnedDuringWait, [true], "the run is pinned while the approval handler waits on it");
    const cardIndex = f.events.findIndex((e) => /can't continue/.test(e));
    const ackIndex = f.events.indexOf("ack:R1");
    assert.notEqual(cardIndex, -1, "the card conveys the refusal");
    assert.notEqual(ackIndex, -1, "the delivery row is acked so the notice is not posted again, here or elsewhere");
    assert.ok(ackIndex > cardIndex, "the ack lands only after the card conveys the refusal (post-then-ack)");
    assert.equal(f.flow.inFlightRuns.has("R1"), false, "the pin is released, so nothing leaks until restart");
  }
});

test("a refusal that leaves the approval with core is acked only once the reopened card shows it", async () => {
  const wait = { status: "refused", reason: "this conversation is over its model budget" } as const;
  for (const lands of [true, false]) {
    const f = fixture({ submit: { status: "queued", runId: "R9" }, wait, held: true });
    const update = f.client.chat.update;
    f.client.chat.update = async (body: any) =>
      lands || !/still pending/.test(body.text) ? update(body) : Promise.reject(new Error("ratelimited"));
    await f.clickApprove();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(/still pending/.test(f.updates.at(-1).text), lands);
    assert.equal(f.events.includes("ack:R9"), lands, "an unseen refusal is left for the delivery poller to post");
    assert.equal(f.flow.inFlightRuns.has("R9"), false, "and the run is not left pinned, or the poller would skip it");
  }
});

test("an approved resume that succeeds leaves no pin behind, and its reply is a new message under the settled card", async () => {
  const f = fixture({
    submit: { status: "queued", runId: "R2" },
    wait: { status: "ok", reply: "done" },
  });
  await f.clickApprove();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.flow.inFlightRuns.has("R2"), false);
  assert.ok(
    f.events.indexOf("ack:R2") > f.events.indexOf("post:done"),
    "the delivery is acked once the reply is posted",
  );
  assert.equal(
    f.posts[0].metadata.event_payload.idempotency_key,
    "run:R2",
    "the reply carries the run's delivery key, so a restart before the ack does not post it again",
  );
  assert.deepEqual(
    f.events.filter((e) => !e.startsWith("ack:")),
    ["card:⏳ Allowing once · rm -rf /tmp/x…", "card:✅ Allowed once · rm -rf /tmp/x", "post:done"],
    "the card settles once core accepts the decision and is never rewritten into the reply",
  );
});

test("the line saying where a request was asked stays on the card through a redraw and the decision", async () => {
  const from = { type: "context", block_id: "hilo_origin", elements: [{ type: "mrkdwn", text: "From <#C5>" }] };
  const f = fixture({ submit: { status: "queued", runId: "R7" }, wait: { status: "ok", reply: "" }, posted: [from] });
  await f.click({ action_id: "hilo_scope", value: "once:req-1" });
  await f.clickApprove();
  const [opened, ...decided] = f.updates.map((update) => update.blocks);
  const choices = opened.findIndex((b: any) => b.type === "actions");
  assert.equal(opened.indexOf(from) + 1, choices, "above the choices");
  for (const blocks of decided) assert.equal(blocks.at(-1), from, "under the decision line");
});

test("More options and choosing how long an approval lasts only redraw the card; the confirm button then grants what it says", async () => {
  const f = fixture({ submit: { status: "queued", runId: "R6" }, wait: { status: "ok", reply: "" } });
  await f.click({ action_id: "hilo_scope", value: "once:req-1" });
  assert.equal(f.updates[0].blocks.at(-3).elements[0].initial_option.value, "once:req-1", "the choices open");
  await f.click({ action_id: "hilo_scope", selected_option: { value: "always:req-1" } });
  assert.equal(f.submitted.length, 0, "neither click decides anything");
  assert.equal(
    f.updates[1].blocks.at(-2).elements[0].text,
    "⚠️ `Example / files` won't ask again in any conversation. Example caution. Revoke in <https://qm.example/settings#approvals|Settings>.",
  );
  assert.deepEqual(
    f.updates[1].blocks.at(-1).elements.map((e: any) => [e.text.text, e.action_id]),
    [
      ["Allow always", "hilo_allow_always"],
      ["Deny", "hilo_deny"],
    ],
  );
  await f.click({ action_id: "hilo_allow_always", value: "req-1" }, "always");
  assert.deepEqual(f.submitted[0].approval, { requestId: "req-1", approved: true, scope: "always" });
  assert.deepEqual(
    f.updates.slice(2).map((update) => update.text),
    [
      "⏳ Allowing always · rm -rf /tmp/x…",
      "✅ Allowed always · rm -rf /tmp/x\nCovers `Example / files` in every conversation. Revoke in <https://qm.example/settings#approvals|Settings>.",
    ],
    "the receipt is complete when core queues the turn and is not drawn again when the turn ends",
  );
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a click that lands after the decision never puts the buttons back or deletes the card", async () => {
  for (const slow of ["lookup", "update", "notice"] as const) {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let first = true;
    const hold = (step: string) => (step === slow && first ? ((first = false), held) : undefined);
    const f = fixture({ submit: { status: "queued", runId: "R13" }, wait: { status: "ok", reply: "" }, hold });
    const radio = () => f.click({ action_id: "hilo_scope", selected_option: { value: "always:req-1" } });
    const clicks =
      slow === "notice" ? [f.clickApprove(), f.clickApprove(), radio()] : [radio(), tick().then(f.clickApprove)];
    for (let i = 0; i < 5; i++) await tick();
    release();
    await Promise.all(clicks);
    assert.equal(f.submitted.length, 1);
    assert.equal(f.updates.at(-1).text, "✅ Allowed once · rm -rf /tmp/x", `slow redraw ${slow}`);
    assert.equal(f.events.includes("delete"), false, `slow redraw ${slow}`);
  }
});

test("a reply that cannot be posted leaves the decision on the card", async () => {
  const f = fixture({ submit: { status: "queued", runId: "R8" }, wait: { status: "ok", reply: "done" } });
  f.client.chat.postMessage = () => Promise.reject(new Error("channel_not_found"));
  await f.clickApprove();
  assert.match(f.updates.at(-1).text, /^✅ Allowed once · rm -rf \/tmp\/x\n⚠️ /);
  assert.deepEqual([f.events.includes("ack:R8"), f.flow.inFlightRuns.has("R8")], [false, false], "the poller posts it");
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
    assert.match(
      f.updates.at(-1).text,
      sent === "once" ? /^✅ Allowed once · / : /^✅ Allowed for this conversation · /,
    );
  }
});

test("a denied card whose turn continues, as a subagent's does, keeps the denial and posts nothing", async () => {
  const f = fixture({ submit: { status: "queued", runId: "R11" }, wait: { status: "ok", reply: "noted" } });
  await f.click({ action_id: "hilo_deny", value: "req-1" });
  assert.equal(f.updates.at(-1).text, "Denied · rm -rf /tmp/x");
  assert.equal(f.posts.length, 0);
});

test("a helper's card is complete when core queues the turn: it already says where the results go", async () => {
  const run = { submit: { status: "queued", runId: "R12" }, wait: { status: "ok", reply: "done" } } as const;
  for (const origin of [undefined, { kind: "automation", destination: { type: "slack", target: "C9" } }]) {
    const f = fixture({ ...run, threadRef: "agent:main:subagent:child", origin });
    await f.clickApprove();
    assert.deepEqual(
      f.updates.map((update) => update.text),
      [
        "⏳ Allowing once · rm -rf /tmp/x…",
        "✅ Allowed once · rm -rf /tmp/x\nResults will return to the original conversation.",
      ],
      "a helper's results return to its parent, also when the parent runs for an automation",
    );
    assert.equal(f.posts.length, 0);
  }
});

test("a card raised by an automation fire says its results go to the destination", async () => {
  const origin = { kind: "automation", destination: { type: "slack", target: "C9" } };
  const f = fixture({ submit: { status: "queued" }, wait: null, origin });
  await f.clickApprove();
  assert.equal(f.updates.at(-1).text, "✅ Allowed once · rm -rf /tmp/x\nResults will be delivered to the destination.");
  assert.equal(f.posts.length, 0);
});

test("an approved resume answered with a reaction settles the card", async () => {
  const f = fixture({ submit: { status: "queued", runId: "R10" }, wait: { status: "react", reactions: ["eyes"] } });
  await f.clickApprove();
  assert.equal(f.updates.at(-1).text, "✅ Allowed once · rm -rf /tmp/x");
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
