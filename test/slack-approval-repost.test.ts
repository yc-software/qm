import assert from "node:assert/strict";
import test from "node:test";
import { createApprovals } from "../src/slack/approvals.ts";
import { createTurnFlow } from "../src/surfaces/turn-flow.ts";
import { createThreadTracker } from "../src/slack/lib.ts";
import type { SlackCoreClient } from "../src/api/slack-core-client.ts";
import type { PendingApproval, TurnResult } from "../src/types.ts";
import { approvalCardValue } from "../src/surfaces/approval-cards.ts";

const send = (to: string, requestId = `req-${to}`): PendingApproval => ({
  requestId,
  command: `slack_send_message {"channel":"${to}","text":"hi"}`,
  summary: "slack_send_message",
  call: { tool: "slack_send_message", input: { channel: to, text: "hi" }, complete: true },
  reason: "asks before each call",
  grantCovers: "Slack / send message",
});
const three = [send("ann"), send("bo"), send("cy", "req-1")];
const single = {
  completeText: "command" as const,
  requestId: "req-1",
  command: "rm -rf /tmp/x",
  reason: "destructive",
};
const showing = (calls: PendingApproval[]) => approvalCardValue("req-1", calls);

type ActionHandler = (args: any) => Promise<void>;

function fixture() {
  const submitted: any[] = [];
  const posts: any[] = [];
  const state: {
    stored: { requesterId: string; text: string; threadRef?: string } | null;
    result: TurnResult;
    hold: Promise<void> | null;
    fetchFails: boolean;
    batch?: PendingApproval[];
    afterSubmit?: PendingApproval[];
  } = {
    stored: { requesterId: "U2", text: "please run it" },
    result: { status: "ok", reply: "done" },
    hold: null,
    fetchFails: false,
  };
  const core = {
    submitTurn: async (body: any) => {
      submitted.push(body);
      if (state.afterSubmit) state.batch = state.afterSubmit;
      if (state.hold) await state.hold;
      return state.result;
    },
    waitRun: async () => null,
    ackRunDelivery: async () => {},
    getApproval: async () => {
      if (state.fetchFails) throw new Error("core unreachable");
      return state.stored
        ? {
            ...single,
            ...(state.batch ? { batch: state.batch } : {}),
            request: {
              actor: { externalId: state.stored.requesterId },
              conversation: {
                kind: "channel",
                threadRef: state.stored.threadRef ?? "ch:C1:1.0",
                channelRef: "C1",
                audience: [],
              },
              deliveryTarget: "C1:1.0",
              text: state.stored.text,
            },
          }
        : null;
    },
  } as unknown as SlackCoreClient;
  const flow = createTurnFlow(core, "slack");
  const directory = {
    classifyActor: async (_client: any, userId: string) => ({ externalId: userId, displayName: userId }),
    classifyUserCached: async (_client: any, userId: string) => ({ actor: { externalId: userId } }),
  } as never;
  const approvals = createApprovals({ core, flow, directory, threads: createThreadTracker() });
  const handlers: Array<{ pattern: RegExp; handler: ActionHandler }> = [];
  approvals.registerActions({ action: (pattern, handler) => void handlers.push({ pattern, handler }) });
  const ephemerals: any[] = [];
  const updates: any[] = [];
  const deletes: any[] = [];
  const views: Array<[string, any]> = [];
  const client = {
    views: {
      open: async (body: any) => (views.push(["open", body]), { view: { id: "V1" } }),
      update: async (body: any) => void views.push(["update", body]),
    },
    chat: {
      delete: async (body: any) => {
        deletes.push(body);
        return { ok: true };
      },
      update: async (body: any) => {
        if (body.text?.length > 4_000) throw Object.assign(new Error("refused"), { data: { error: "msg_too_long" } });
        updates.push(body);
        return { ok: true };
      },
      postMessage: async (body: any) => {
        posts.push(body);
        return { ok: true, ts: "9.9" };
      },
      postEphemeral: async (body: any) => {
        ephemerals.push(body);
        return { ok: true };
      },
    },
  };
  const click = async (clickerId: string, actionId = "hilo_allow_once", value = showing([single])): Promise<void> => {
    const hilo = handlers.find((h) => h.pattern.test(actionId))!;
    const on = actionId.startsWith("hilo_review_")
      ? { view: { id: "V1", private_metadata: value } }
      : { channel: { id: "C1" }, message: { ts: "1.0" }, trigger_id: "T1" };
    await hilo.handler({
      ack: async () => {},
      body: { user: { id: clickerId }, ...on },
      action: { action_id: actionId, value },
      client,
    });
  };
  const rememberStale = (requesterId: string, text: string): void => {
    approvals.rememberSlackApprovals([single], {
      requesterId,
      channel: "C1",
      approvalChannel: "C1",
      threadOnly: false,
      turn: {
        actor: { externalId: requesterId },
        conversation: { kind: "channel", threadRef: "ch:C1:1.0", channelRef: "C1", audience: [] },
        deliveryTarget: "C1",
        text,
      },
    });
  };
  return { state, submitted, ephemerals, updates, deletes, posts, views, click, rememberStale };
}

test("one click decides every call the card shows, in the order shown, in one turn with one reply", async () => {
  for (const [actionId, approved, line] of [
    ["hilo_allow_once", true, "✅ Allowed · slack_send_message × 3"],
    ["hilo_allow_always", true, "✅ Always allowed · slack_send_message × 3"],
    ["hilo_deny", false, "Declined · slack_send_message × 3"],
  ] as const) {
    const f = fixture();
    f.state.batch = three;
    await f.click("U1", actionId, showing(three));
    assert.equal(f.submitted.length, 0, "only the person who asked decides");
    await f.click("U2", actionId, showing(three));
    assert.deepEqual(
      f.submitted.map((turn) => turn.approval),
      [
        {
          requestId: "req-ann",
          approved,
          ...(approved ? { scope: actionId === "hilo_allow_once" ? "once" : "always" } : {}),
          also: ["req-bo", "req-1"],
        },
      ],
    );
    assert.equal(f.updates.at(-1).text.split("\n")[0], line);
    assert.deepEqual(
      f.posts.map((post) => post.text),
      approved ? ["done"] : [],
    );
  }
});

test("a card that no longer shows what core holds is redrawn with what it holds, and only Decline decides", async () => {
  const f = fixture();
  for (const held of [three, three.slice(1), undefined]) {
    f.state.batch = held;
    await f.click("U2", "hilo_allow_once", showing([send("dee"), ...three]));
    assert.equal(f.submitted.length, 0);
    const redrawn = f.updates.at(-1);
    assert.match(redrawn.text, /^This card was out of date\. Review the request and choose again\./);
    assert.match(
      redrawn.text,
      held
        ? /channel: "cy".*Always allow covers Slack \/ send message with any arguments/s
        : /Command: rm -rf \/tmp\/x/,
    );
    assert.equal(redrawn.blocks.at(-1).elements[0].value, showing(held ?? [single]));
  }
  f.state.fetchFails = true;
  const redraws = f.updates.length;
  await f.click("U2", "hilo_allow_once", showing(three));
  assert.deepEqual([f.submitted.length, f.updates.length], [0, redraws], "core cannot say what is held: no guess");
  assert.match(f.ephemerals.at(-1).text, /couldn't check on that approval/);
  f.state.fetchFails = false;
  f.state.batch = [three[0]!, { ...three[1]!, grantModes: { session: true, always: false } }, three[2]!];
  await f.click("U2", "hilo_allow_always", showing(three));
  assert.equal(f.submitted.length, 0, "a grant one call no longer offers is not asked of core");
  assert.doesNotMatch(JSON.stringify(f.updates.at(-1).blocks), /hilo_allow_always/);
  f.state.batch = three.slice(1);
  await f.click("U2", "hilo_deny", showing(three));
  assert.deepEqual(f.submitted.at(-1).approval, { requestId: "req-bo", approved: false, also: ["req-1"] });
  assert.equal(f.updates.at(-1).text.split("\n")[0], "Declined · slack_send_message × 2");
});

test("a stale redraw and pending retry keep the whole proposal when the notice fits only in blocks", async () => {
  const f = fixture();
  const prefix = `Command: ${single.command}\nFlagged as: destructive\n\n`;
  const command = "x".repeat(40_000 - prefix.length - "Command: \nFlagged as: destructive".length);
  const batch = [
    { ...single, requestId: "req-2" },
    { ...single, command },
  ];
  f.state.batch = batch;
  await f.click("U2", "hilo_allow_once", showing([single]));
  assert.equal(f.submitted.length, 0);
  assert.match(JSON.stringify(f.updates.at(-1).blocks), /out of date/);
  f.state.result = { status: "pending_approval", pendingApprovals: batch, reason: "still held" };
  await f.click("U2", "hilo_allow_once", showing(batch));
  assert.match(JSON.stringify(f.updates.at(-1).blocks), /still held/);
  for (const update of [f.updates[0], f.updates.at(-1)]) {
    assert.equal(update.text, undefined);
    const shown = JSON.stringify(update.blocks);
    assert.equal(shown.match(/x{100,}/g)!.join("").length, command.length);
    assert.match(shown, /hilo_allow_once/);
  }
});

test("neither Allow action accepts incomplete details or a changed call with the same request ID", async () => {
  const f = fixture();
  for (const action of ["hilo_allow_once", "hilo_allow_always"]) {
    f.state.batch = [send("dee", "req-ann"), ...three.slice(1)];
    await f.click("U2", action, showing(three));
    assert.match(JSON.stringify(f.updates.at(-1).blocks), /dee/);
    f.state.batch = [send("x".repeat(45_000), "req-ann"), ...three.slice(1)];
    await f.click("U2", action, showing(f.state.batch));
    assert.doesNotMatch(JSON.stringify(f.updates.at(-1).blocks), /hilo_allow/);
    assert.match(JSON.stringify(f.updates.at(-1).blocks), /Decline all 3 requests. The request exceeds Slack's/);
    assert.equal(f.submitted.length, 0);
  }
});

test("Review opens Slack's modal at once, then fills it from core, for the person who asked", async () => {
  const f = fixture();
  f.state.batch = Array.from({ length: 105 }, (_, i) => ({
    ...send(`C${i}`, i === 104 ? "req-1" : `req-call-${i}`),
    purpose: `Notify C${i} about ${"the schedule ".repeat(30)}`,
  }));
  await f.click("U2", "hilo_review", showing(f.state.batch));
  const [[opened, loading], [, filled]] = f.views as [[string, any], [string, any]];
  assert.deepEqual([opened, loading.trigger_id, loading.view.blocks[0].text.text], ["open", "T1", "Loading…"]);
  assert.equal(filled.view_id, "V1");
  assert.match(JSON.stringify(filled.view.blocks), /channel: \\"C0\\".*channel: \\"C8\\"/);
  assert.equal(f.updates.length + f.submitted.length, 0, "looking decides and redraws nothing");

  await f.click("U2", "hilo_review_next", filled.view.private_metadata);
  const next = f.views.at(-1)![1];
  assert.deepEqual([next.view_id, JSON.parse(next.view.private_metadata).page], ["V1", 1]);
  assert.match(JSON.stringify(next.view.blocks), /channel: \\"C104\\"/);
  for (const page of [0.5, "1", undefined])
    await f.click("U2", "hilo_review_next", JSON.stringify({ card: "req-1", channel: "C1", page }));
  await f.click("U2", "hilo_review_next", "{");
  assert.equal(f.views.at(-1)![1], next, "a page turn that does not name a card and a whole page shows nothing");

  await f.click("U1", "hilo_review", showing(f.state.batch));
  assert.deepEqual(f.views.at(-1)![1].view.blocks, [
    {
      type: "section",
      text: { type: "mrkdwn", text: "Only the person who requested this command can approve or deny it." },
    },
  ]);
  f.state.stored = null;
  await f.click("U2", "hilo_review", showing(f.state.batch));
  assert.match(JSON.stringify(f.views.at(-1)![1].view.blocks), /no longer active/);
  assert.deepEqual(f.deletes, [{ channel: "C1", ts: "1.0" }]);
});

test("a click resumes from the stored record, not from whatever the card registry last cached", async () => {
  const f = fixture();
  f.rememberStale("U1", "any update on that?");

  await f.click("U1");
  assert.equal(f.submitted.length, 0, "the stale cached requester no longer resolves this approval");
  assert.match(f.ephemerals[0]?.text ?? "", /Only the person who requested/);

  await f.click("U2");
  assert.equal(f.submitted.length, 1, "the record's requester resumes the turn");
  assert.equal(f.submitted[0].text, "please run it", "the resume replays the record's request, not the cached re-post");
  assert.equal(f.submitted[0].approval.requestId, "req-1");
  assert.equal(f.submitted[0].approval.approved, true);
});

test("a click on a card whose record is already consumed deletes the card and posts nothing", async () => {
  const f = fixture();
  f.state.stored = null;
  f.rememberStale("U1", "please run it");

  await f.click("U1");
  assert.equal(f.submitted.length, 0);
  assert.equal(f.posts.length + f.ephemerals.length + f.updates.length, 0);
  assert.deepEqual(f.deletes, [{ channel: "C1", ts: "1.0" }]);
});

test("a second click while the approved turn is still running says still-working, never expired", async () => {
  const f = fixture();
  let release!: () => void;
  f.state.hold = new Promise<void>((resolve) => (release = resolve));

  const firstClick = f.click("U2");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.submitted.length, 1, "the first click is in flight");

  f.state.stored = null;
  await f.click("U2");
  assert.match(f.ephemerals[0]?.text ?? "", /being resolved right now/);
  assert.doesNotMatch(
    f.ephemerals[0]?.text ?? "",
    /person who requested/,
    "the peek claims nothing about who clicked — it has only a possibly-stale cached requester",
  );
  assert.equal(
    f.updates.some((u) => /expired/.test(String(u.text ?? ""))),
    false,
    "the live card is never rewritten to expired while the turn runs",
  );

  release();
  await firstClick;
  assert.match(String(f.posts.at(-1)?.text ?? ""), /done/);
});

test("an approval sealed behind another pending approval keeps an honest, live card", async () => {
  const f = fixture();
  f.state.result = {
    status: "pending_approval",
    sessionId: "S1",
    reason: "This conversation is waiting for someone else to resolve a pending approval.",
  };

  await f.click("U2");
  assert.equal(f.submitted.length, 1);
  const card = f.updates.at(-1);
  assert.match(String(card?.text ?? ""), /waiting for someone else/);
  const buttonValues = JSON.stringify(card?.blocks ?? []);
  assert.match(buttonValues, /req-1/, "the re-rendered card keeps live buttons for the real request");
  assert.doesNotMatch(buttonValues, /unknown command/);

  f.state.fetchFails = true;
  f.state.result = { status: "ok", reply: "done" };
  await f.click("U2");
  assert.equal(f.submitted.length, 1, "a cached card cannot authorize a call while core is unavailable");
  assert.match(f.ephemerals.at(-1).text, /couldn't check on that approval/);
  f.state.fetchFails = false;
  await f.click("U2");
  assert.equal(f.submitted.length, 2);
  assert.match(String(f.posts.at(-1)?.text ?? ""), /done/);
});

test("a sealed-out deny never claims the command was denied", async () => {
  const f = fixture();
  f.state.result = {
    status: "pending_approval",
    sessionId: "S1",
    reason: "This conversation is waiting for someone else to resolve a pending approval.",
    pendingApprovals: [{ requestId: "req-2", command: "ls", reason: "the approval that seals the conversation" }],
  };

  await f.click("U2", "hilo_deny");
  assert.equal(f.submitted.length, 1);
  assert.equal(
    f.updates.some((u) => /Declined/.test(String(u.text ?? ""))),
    false,
    "the card must not report a denial that never reached the record",
  );
  assert.match(String(f.updates.at(-1)?.text ?? ""), /waiting for someone else/);

  f.state.result = { status: "refused", refusalKind: "approval_denied", reason: "approval declined for rm -rf /tmp/x" };
  f.state.hold = new Promise<void>((resume) => setImmediate(() => ((f.state.stored = null), resume())));
  await f.click("U2", "hilo_deny");
  assert.equal(f.submitted.length, 2, "the restored card still denies once the conversation is unblocked");
  assert.match(String(f.updates.at(-1)?.text ?? ""), /Declined/);
});

test("cold delegated approval resumes the child without posting its reply a second time", async () => {
  const f = fixture();
  f.state.stored = { requesterId: "U2", text: "run delegated command", threadRef: "agent:main:subagent:child" };
  f.state.result = { status: "ok", reply: "delegated result" };
  await f.click("U2");
  assert.equal(f.submitted.length, 1);
  assert.equal(f.submitted[0].conversation.threadRef, "agent:main:subagent:child");
  assert.equal(f.posts.length, 0);
  assert.match(JSON.stringify(f.updates), /original conversation/);
});

test("a decision core hands back as still pending preserves the same approval card instead of promising a replacement", async () => {
  const f = fixture();
  f.state.result = {
    status: "pending_approval",
    pendingApprovals: [
      {
        requestId: "req-1",
        command: "publish",
        completeText: "command" as const,
        reason: "only once allowed",
        grantModes: { session: false, always: false },
      },
    ],
  };
  await f.click("U2");
  const last = JSON.stringify(f.updates.at(-1));
  assert.match(last, /hilo_allow_once/);
  assert.doesNotMatch(last, /needs approval; its card will arrive separately/);
  assert.equal(f.posts.length, 0);
});

test("retry notices use the remaining blocks, continuing privately only when the card is full", async () => {
  const reason = "x".repeat(6200) + "still waiting";
  for (const size of [1, 47]) {
    const f = fixture();
    const batch = Array.from({ length: size }, (_, i) => ({ ...single, requestId: `req-${i + 1}` }));
    f.state.batch = batch;
    f.state.result = { status: "pending_approval", pendingApprovals: batch, reason };
    await f.click("U2", "hilo_allow_once", showing(batch));
    const { blocks } = f.updates.at(-1);
    assert.equal(blocks.length, Math.min(size + 4, 50));
    assert.equal(blocks.at(-1).type, "actions");
    assert.deepEqual(
      f.ephemerals.map((e) => e.user),
      size === 1 ? [] : ["U2"],
    );
    assert.equal([...blocks, ...f.ephemerals.flatMap((e) => e.blocks)].map((b) => b.text?.text).join(""), reason);
  }
});

test("a narrowed batch reopens with each stored choice and Allow works after recovery", async () => {
  const f = fixture();
  f.state.batch = three;
  const left = three.map((call, i) => ({ ...call, grantModes: { session: i === 0, always: false } }));
  f.state.result = { status: "pending_approval", pendingApprovals: [left[0]!], reason: "approve once or decline" };
  f.state.afterSubmit = left;
  await f.click("U2", "hilo_allow_always", showing(three));
  const { text, blocks } = f.updates.at(-1);
  assert.match(text, /^approve once or decline\n/);
  const buttons = blocks.at(-1).elements;
  assert.deepEqual(
    buttons.map((b: any) => b.action_id),
    ["hilo_allow_once", "hilo_deny"],
  );
  const recovered = fixture();
  recovered.state.batch = left;
  await recovered.click("U2", "hilo_allow_once", buttons[0].value);
  assert.equal(recovered.submitted[0]?.approval.scope, "once");
});

test("a failed refresh preserves each returned choice until the next click reaches core", async () => {
  const f = fixture();
  f.state.batch = three;
  const left = three.map((call, i) => ({ ...call, grantModes: { session: i !== 0, always: false } }));
  f.state.result = { status: "pending_approval", pendingApprovals: left };
  f.state.hold = new Promise<void>((resume) => setImmediate(() => ((f.state.fetchFails = true), resume())));
  await f.click("U2", "hilo_allow_always", showing(three));
  const buttons = f.updates.at(-1).blocks.at(-1).elements;
  assert.deepEqual(
    buttons.map((b: any) => b.action_id),
    ["hilo_allow_once", "hilo_deny"],
  );
  const recovered = fixture();
  recovered.state.batch = left;
  await recovered.click("U2", "hilo_allow_once", buttons[0].value);
  assert.equal(recovered.submitted[0]?.approval.scope, "once");
});

test("a deny click replaces the buttons before the resumed turn runs, then records the denial", async () => {
  const f = fixture();
  let release!: () => void;
  f.state.hold = new Promise<void>((resolve) => (release = resolve));
  f.state.result = { status: "ok", reply: "Understood, I won't run it." };

  const clicked = f.click("U2", "hilo_deny");
  for (let i = 0; i < 20 && !f.submitted.length; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.submitted.length, 1, "the resumed turn is in flight");
  assert.equal(f.updates.length, 1, "the card was rewritten before the turn finished");
  assert.equal(f.updates[0].text, "⏳ Declining · rm -rf /tmp/x…");
  assert.equal(JSON.stringify(f.updates[0].blocks).includes("hilo_"), false, "no buttons remain to click again");

  release();
  await clicked;
  const final = f.updates.at(-1);
  assert.equal(final.text, "Declined · rm -rf /tmp/x");
  assert.equal(JSON.stringify(final.blocks).includes("hilo_"), false);
  assert.equal(f.ephemerals.length, 0);
});

test("an allow click shows the decision in progress, then keeps it on the card and posts the reply below", async () => {
  const f = fixture();
  let release!: () => void;
  f.state.hold = new Promise<void>((resolve) => (release = resolve));
  f.state.result = { status: "ok", reply: "Removed it." };

  const clicked = f.click("U2", "hilo_allow_once");
  for (let i = 0; i < 20 && !f.submitted.length; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.updates[0]?.text, "⏳ Allowing · rm -rf /tmp/x…");
  assert.equal(JSON.stringify(f.updates[0].blocks).includes("hilo_"), false);

  release();
  await clicked;
  assert.equal(f.updates.at(-1).text, "✅ Allowed · rm -rf /tmp/x");
  assert.deepEqual(
    f.posts.map((post) => post.text),
    ["Removed it."],
  );
});

test("a refused turn leaves the card saying what became of the decision", async () => {
  const f = fixture();
  const stored = f.state.stored;
  f.state.result = { status: "refused", reason: "this conversation is over its model budget" };
  await f.click("U2", "hilo_allow_once");
  const reopened = f.updates.at(-1);
  assert.match(reopened.text, /model budget — the approval is still pending/);
  assert.match(reopened.text, /Command: rm -rf \/tmp\/x\nFlagged as: destructive/);
  assert.match(JSON.stringify(reopened.blocks), /hilo_allow_once/);
  assert.doesNotMatch(JSON.stringify(f.updates), /✅/, "core still holds the approval, so nothing was allowed");

  f.state.hold = new Promise<void>((resume) => setImmediate(() => ((f.state.stored = null), resume())));
  await f.click("U2", "hilo_allow_once");
  assert.equal(
    f.updates.at(-1).text,
    "✅ Allowed · rm -rf /tmp/x\nI can't continue — this conversation is over its model budget.",
    "core took the approval before refusing the turn, so the decision stands",
  );

  Object.assign(f.state, { stored, hold: null });
  const reason = "that approval request expired — ask again if you still want it to run";
  f.state.result = { status: "refused", refusalKind: "approval_expired", reason };
  await f.click("U2", "hilo_allow_once");
  assert.equal(
    f.updates.at(-1).text,
    "No longer active · rm -rf /tmp/x\nThat approval request expired — ask again if you still want it to run.",
  );
});

test("a turn that could not be followed calls the approval pending only while core still holds it", async () => {
  const f = fixture();
  f.state.result = { status: "queued", runId: "R1" };
  await f.click("U2", "hilo_allow_once");
  assert.match(f.updates.at(-1).text, /the approval is still pending/);
  f.state.hold = new Promise<void>((resume) => setImmediate(() => ((f.state.stored = null), resume())));
  await f.click("U2", "hilo_allow_once");
  assert.match(f.updates.at(-1).text, /^✅ Allowed · rm -rf \/tmp\/x\n⚠️ /);
});

test("an allowed channel turn that answered through its own post settles the card without a failure note", async () => {
  const f = fixture();
  f.state.result = { status: "silent" };

  await f.click("U2", "hilo_allow_once");
  const final = f.updates.at(-1);
  assert.equal(final.text, "✅ Allowed · rm -rf /tmp/x");
  assert.doesNotMatch(JSON.stringify(final), /can't continue/);
});
