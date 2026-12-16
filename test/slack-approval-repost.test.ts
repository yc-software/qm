import assert from "node:assert/strict";
import test from "node:test";
import { createApprovals } from "../src/slack/approvals.ts";
import { createTurnFlow } from "../src/surfaces/turn-flow.ts";
import { createThreadTracker } from "../src/slack/lib.ts";
import type { SlackCoreClient } from "../src/api/slack-core-client.ts";
import type { TurnResult } from "../src/types.ts";

type ActionHandler = (args: any) => Promise<void>;

function fixture() {
  const submitted: any[] = [];
  const posts: any[] = [];
  const state: {
    stored: { requesterId: string; text: string; threadRef?: string } | null;
    result: TurnResult;
    hold: Promise<void> | null;
    fetchFails: boolean;
  } = {
    stored: { requesterId: "U2", text: "please run it" },
    result: { status: "ok", reply: "done" },
    hold: null,
    fetchFails: false,
  };
  const core = {
    submitTurn: async (body: any) => {
      submitted.push(body);
      if (state.hold) await state.hold;
      return state.result;
    },
    waitRun: async () => null,
    ackRunDelivery: async () => {},
    getApproval: async () => {
      if (state.fetchFails) throw new Error("core unreachable");
      return state.stored
        ? {
            requestId: "req-1",
            command: "rm -rf /tmp/x",
            reason: "destructive",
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
  const client = {
    chat: {
      delete: async (body: any) => {
        deletes.push(body);
        return { ok: true };
      },
      update: async (body: any) => {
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
  const click = async (clickerId: string, actionId = "hilo_allow_once"): Promise<void> => {
    const hilo = handlers.find((h) => h.pattern.test(actionId))!;
    await hilo.handler({
      ack: async () => {},
      body: { user: { id: clickerId }, channel: { id: "C1" }, message: { ts: "1.0" } },
      action: { action_id: actionId, value: "req-1" },
      client,
    });
  };
  const rememberStale = (requesterId: string, text: string): void => {
    approvals.rememberSlackApprovals([{ requestId: "req-1", command: "rm -rf /tmp/x", reason: "destructive" }], {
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
  return { state, submitted, ephemerals, updates, deletes, posts, click, rememberStale };
}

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
  assert.equal(
    f.submitted.length,
    2,
    "sealedOut re-registered the card, so it resolves even while the record fetch is failing",
  );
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
    f.updates.some((u) => /Denied/.test(String(u.text ?? ""))),
    false,
    "the card must not report a denial that never reached the record",
  );
  assert.match(String(f.updates.at(-1)?.text ?? ""), /waiting for someone else/);

  f.state.result = { status: "refused", refusalKind: "approval_denied", reason: "approval declined for rm -rf /tmp/x" };
  f.state.hold = new Promise<void>((resume) => setImmediate(() => ((f.state.stored = null), resume())));
  await f.click("U2", "hilo_deny");
  assert.equal(f.submitted.length, 2, "the restored card still denies once the conversation is unblocked");
  assert.match(String(f.updates.at(-1)?.text ?? ""), /Denied/);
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

test("a rejected grant scope preserves the same approval card instead of promising a replacement", async () => {
  const f = fixture();
  f.state.result = {
    status: "pending_approval",
    pendingApprovals: [
      {
        requestId: "req-1",
        command: "publish",
        reason: "only once allowed",
        grantModes: { session: false, always: false },
      },
    ],
  };
  await f.click("U2", "hilo_allow_session");
  const last = JSON.stringify(f.updates.at(-1));
  assert.match(last, /hilo_allow_once/);
  assert.doesNotMatch(last, /hilo_allow_session/);
  assert.doesNotMatch(last, /new command needs approval/);
  assert.equal(f.posts.length, 0);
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
  assert.equal(f.updates[0].text, "⏳ Denying…\n> rm -rf /tmp/x");
  assert.equal(JSON.stringify(f.updates[0].blocks).includes("hilo_"), false, "no buttons remain to click again");

  release();
  await clicked;
  const final = f.updates.at(-1);
  assert.equal(final.text, "Denied\n> rm -rf /tmp/x");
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
  assert.equal(f.updates[0]?.text, "⏳ Allowing once…\n> rm -rf /tmp/x");
  assert.equal(JSON.stringify(f.updates[0].blocks).includes("hilo_"), false);

  release();
  await clicked;
  assert.equal(f.updates.at(-1).text, "✅ Allowed once\n> rm -rf /tmp/x");
  assert.deepEqual(
    f.posts.map((post) => post.text),
    ["Removed it."],
  );
});

test("a refused turn leaves the card saying what became of the decision", async () => {
  const f = fixture();
  const stored = f.state.stored;
  f.state.result = { status: "refused", reason: "this conversation is over its model budget" };
  await f.click("U2", "hilo_allow_always");
  const reopened = f.updates.at(-1);
  assert.match(reopened.text, /model budget — the approval is still pending/);
  assert.match(JSON.stringify(reopened.blocks), /hilo_allow_once/);
  assert.doesNotMatch(JSON.stringify(f.updates), /✅/, "core still holds the approval, so nothing was allowed");

  f.state.hold = new Promise<void>((resume) => setImmediate(() => ((f.state.stored = null), resume())));
  await f.click("U2", "hilo_allow_once");
  assert.equal(
    f.updates.at(-1).text,
    "✅ Allowed once\n> rm -rf /tmp/x\nI can't continue — this conversation is over its model budget.",
    "core took the approval before refusing the turn, so the decision stands",
  );

  Object.assign(f.state, { stored, hold: null });
  const reason = "that approval request expired — ask again if you still want it to run";
  f.state.result = { status: "refused", refusalKind: "approval_expired", reason };
  await f.click("U2", "hilo_allow_once");
  assert.equal(
    f.updates.at(-1).text,
    "No longer active\n> rm -rf /tmp/x\nThat approval request expired — ask again if you still want it to run.",
  );
});

test("a turn that could not be followed calls the approval pending only while core still holds it", async () => {
  const f = fixture();
  f.state.result = { status: "queued", runId: "R1" };
  await f.click("U2", "hilo_allow_once");
  assert.match(f.updates.at(-1).text, /the approval is still pending/);
  f.state.hold = new Promise<void>((resume) => setImmediate(() => ((f.state.stored = null), resume())));
  await f.click("U2", "hilo_allow_once");
  assert.match(f.updates.at(-1).text, /^✅ Allowed once\n> rm -rf \/tmp\/x\n⚠️ /);
});

test("an allowed channel turn that answered through its own post settles the card without a failure note", async () => {
  const f = fixture();
  f.state.result = { status: "silent" };

  await f.click("U2", "hilo_allow_once");
  const final = f.updates.at(-1);
  assert.equal(final.text, "✅ Allowed once\n> rm -rf /tmp/x");
  assert.doesNotMatch(JSON.stringify(final), /can't continue/);
});
