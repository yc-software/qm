import assert from "node:assert/strict";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { test } from "node:test";
import { loopItemRoutes } from "../src/api/routes/loop-items.ts";
import type { LoopServiceDeps } from "../src/api/routes/loops.ts";
import { findRoute, run, type ApiCtx } from "../src/api/routes/route.ts";
import { ensureDefaultInboxLoops, inboxSyncCronAction } from "../src/loops/inbox-loop.ts";
import type { Cron } from "../src/triggers/types.ts";
import type { Loop, LoopItem } from "../src/loops/types.ts";
import type { LedgerItemView } from "../src/loops/ledger-view.ts";
import type { SlackUserClient } from "../src/loops/sources/adapter.ts";
import { sleep } from "../src/util/async.ts";
import { fakeFire, loopServices } from "./support/loop-services.ts";
import { fakeRes } from "./support/route-response.ts";
import { personalScope } from "../src/types.ts";

interface World {
  loops: LoopServiceDeps;
  crons: Map<string, Cron>;
  sent: Array<{ host: string; body: unknown }>;
  slackOk: boolean;
  followUps: Array<{ itemId: string; message: string; actorId: string }>;
  actions: Array<{ kind: string; args: Record<string, unknown> }>;
  tokens: boolean;
}

let cronSeq = 0;

function world(over: { tokens?: boolean } = {}): World {
  const w: World = {
    loops: loopServices(
      fakeFire({
        followUp: async (loop: Loop, item: LoopItem, message: string, actorId: string) => {
          w.followUps.push({ itemId: item.id, message, actorId });
          await w.loops.items.appendThread(item.id, [{ role: "human", text: message, actorId }]);
          await w.loops.items.appendThread(item.id, [{ role: "agent", text: "shortened it" }]);
          await w.loops.items.setProposal(item.id, { data: { body: "shorter" }, by: "agent" });
          return w.loops.items.get(item.id);
        },
        itemAction: async (_loop: Loop, _item: LoopItem, kind: string, args: Record<string, unknown>) => {
          w.actions.push({ kind, args });
          return { ok: true, reply: `did ${kind}` };
        },
      }),
    ),
    crons: new Map(),
    sent: [],
    slackOk: true,
    followUps: [],
    actions: [],
    tokens: over.tokens !== false,
  };
  return w;
}

function slackClientFor(w: World): (token: string) => SlackUserClient {
  const call = (api: string) => async (args: Record<string, unknown>) => {
    w.sent.push({ host: api, body: args });
    if (!w.slackOk) {
      throw Object.assign(new Error("An API error occurred"), { data: { ok: false, error: "not_in_channel" } });
    }
    return { ok: true };
  };
  return () => ({ chat: { postMessage: call("chat.postMessage") }, reactions: { add: call("reactions.add") } });
}

async function call(
  w: World,
  over: {
    method: string;
    path: string;
    body?: unknown;
    capability?: Record<string, unknown> | null;
    actor?: string;
    sessionForThread?: string;
    flagEnabled?: (flag: string, scope: string) => Promise<boolean>;
    managers?: string[];
    admin?: boolean;
    appOwner?: string;
  },
): Promise<{ status: number; body: unknown }> {
  const url = new URL(`http://x${over.path}`);
  const found = findRoute(loopItemRoutes, over.method, url.pathname);
  assert.ok(found, `${over.method} ${over.path} should match a loop item route`);
  const { res, out } = fakeRes();
  const app = {
    isOrgAdmin: async () => over.admin === true,
    membershipControlsScope: async () => false,
    managesScope: async (id: string) => over.managers?.includes(id) ?? false,
    samePerson: async (a: string, b: string) => a === b,
    isRegisteredBot: async (id: string) => id === over.appOwner,
    getCron: async (id: string) => w.crons.get(id) ?? null,
    createCron: async (input: Record<string, unknown>) => {
      const cron = { id: `cron-${++cronSeq}`, enabled: true, ...input } as unknown as Cron;
      w.crons.set(cron.id, cron);
      return cron;
    },
    updateCron: async (id: string, patch: Record<string, unknown>) => {
      const cur = w.crons.get(id);
      if (!cur) return null;
      const next = { ...cur, ...patch } as Cron;
      w.crons.set(id, next);
      return next;
    },
    setCronEnabled: async (id: string, enabled: boolean) => {
      const cur = w.crons.get(id);
      if (cur) w.crons.set(id, { ...cur, enabled });
    },
  };
  const ctx = {
    res,
    url,
    pathname: url.pathname,
    method: over.method,
    body: over.body ?? null,
    params: found.params,
    capability: over.capability === undefined ? CAP : over.capability,
    deps: {
      featureFlags: { enabled: over.flagEnabled ?? (async () => true) },
      loops: w.loops,
      sessions: {
        getByThread: async (threadRef: string) =>
          over.sessionForThread && threadRef === "thread-9" ? { id: over.sessionForThread } : null,
      },
      loopSlackClient: slackClientFor(w),
      ...(w.tokens
        ? {
            keychain: { connectorAccessToken: async () => "tok" },
          }
        : {}),
    },
    app,
  } as unknown as ApiCtx;
  await run(found.route, found.params, ctx);
  return out;
}

const CAP = {
  actorId: "josh",
  scopeId: personalScope("josh"),
  audienceScopeId: personalScope("josh"),
  internalAudience: true,
  personAuthority: true,
  exp: 0,
};

const PORTAL = null;

const ITEM = {
  source: "slack",
  sourceKey: "C1:1.2",
  title: "#launches",
  from: "Ada",
  snippet: "can you review my launch post?",
  receivedAt: 1234,
  draft: { body: "Looking now — back to you within the hour." },
  slack: { channelId: "C1", ts: "1.2", isDirectMessage: false },
};

async function inboxLoop(w: World, source = "slack"): Promise<Loop> {
  return (await ensureDefaultInboxLoops(w.loops.store, "josh")).find((loop) => loop.sources?.includes(source))!;
}

async function seed(
  w: World,
  item: Record<string, unknown> = ITEM,
): Promise<{ w: World; loop: Loop; item: LedgerItemView }> {
  const loop = await inboxLoop(w);
  const out = await call(w, { method: "POST", path: `/v1/loops/${loop.id}/items`, body: { items: [item] } });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  const listed = await call(w, { method: "GET", path: `/v1/loops/${loop.id}/items` });
  const items = (listed.body as { items: LedgerItemView[] }).items;
  return { w, loop, item: items[0]! };
}

test("ingest needs an agent capability, not a portal session", async () => {
  const w = world();
  const loop = await inboxLoop(w);
  const fromPortal = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items?principalId=josh`,
    body: { items: [ITEM] },
    capability: PORTAL,
  });
  assert.equal(fromPortal.status, 403);
  const ok = await call(w, { method: "POST", path: `/v1/loops/${loop.id}/items`, body: { items: [ITEM] } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { created: 1, updated: 0, skipped: 0 });
});

test("a personal loop's items stay out of a private channel, a group DM and a cron posting elsewhere", async () => {
  const w = world();
  const loop = await inboxLoop(w);
  for (const room of ["channel:C9", "group:G1", undefined]) {
    const shared = { ...CAP, scopeId: room ?? CAP.scopeId, audienceScopeId: room };
    const path = `/v1/loops/${loop.id}/items`;
    assert.equal((await call(w, { method: "POST", path, body: { items: [ITEM] }, capability: shared })).status, 403);
    assert.equal((await call(w, { method: "GET", path, capability: shared })).status, 403);
  }
});

test("another person cannot read the ledger at all", async () => {
  const w = world();
  const loop = await inboxLoop(w);
  const out = await call(w, {
    method: "GET",
    path: `/v1/loops/${loop.id}/items`,
    capability: { ...CAP, actorId: "ada", scopeId: personalScope("ada") },
  });
  assert.equal(out.status, 403);
});

test("ingest stamps the drafting session from the caller's thread", async () => {
  const w = world();
  const loop = await inboxLoop(w);
  await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items`,
    body: { items: [ITEM] },
    capability: { ...CAP, threadRef: "thread-9" },
    sessionForThread: "sess-42",
  });
  const [item] = await w.loops.items.byLoop(loop.id);
  assert.equal(item?.proposal?.sessionId, "sess-42");
});

test("ingest rejects malformed items with a pointed message", async () => {
  const w = world();
  const loop = await inboxLoop(w);
  const out = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items`,
    body: { items: [{ ...ITEM, slack: undefined }] },
  });
  assert.equal(out.status, 400);
  assert.match(String((out.body as { message: string }).message), /items\[0\]: slack items need/);
});

test("ingest refuses a source this loop does not declare", async () => {
  const w = world();
  const { loop } = await w.loops.store.create({
    owner: "josh",
    createdBy: "josh",
    ownerScopeId: personalScope("josh"),
    name: "Sentry triage",
    sources: ["gmail"],
    playbook: "triage",
    successCondition: "fixed",
  });
  const out = await call(w, { method: "POST", path: `/v1/loops/${loop.id}/items`, body: { items: [ITEM] } });
  assert.equal(out.status, 400);
  assert.match(String((out.body as { message: string }).message), /does not accept "slack"/);
});

test("a loop with no source adapter ingests an opaque payload", async () => {
  const w = world();
  const { loop } = await w.loops.store.create({
    owner: "josh",
    createdBy: "josh",
    ownerScopeId: personalScope("josh"),
    name: "Sentry triage",
    playbook: "triage",
    successCondition: "fixed",
  });
  const ok = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items`,
    body: {
      items: [
        {
          dedupeKey: "SENTRY-42",
          summary: "TypeError in checkout",
          sourceAt: 99,
          sourcePayload: { issue: "SENTRY-42", culprit: "checkout.ts", events: 12 },
          proposal: { plan: "guard the null" },
        },
      ],
    },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const [item] = await w.loops.items.byLoop(loop.id);
  assert.deepEqual(item?.sourcePayload, { issue: "SENTRY-42", culprit: "checkout.ts", events: 12 });
  assert.deepEqual(item?.proposal?.data, { plan: "guard the null" });
  assert.equal(item?.status, "ready");
});

test("an opaque item needs a dedupe key and an object payload", async () => {
  const w = world();
  const { loop } = await w.loops.store.create({
    owner: "josh",
    createdBy: "josh",
    ownerScopeId: personalScope("josh"),
    name: "Sentry triage",
    playbook: "triage",
    successCondition: "fixed",
  });
  const noKey = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items`,
    body: { items: [{ sourcePayload: {} }] },
  });
  assert.equal(noKey.status, 400);
  const huge = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items`,
    body: { items: [{ dedupeKey: "k", sourcePayload: { blob: "x".repeat(70_000) } }] },
  });
  assert.equal(huge.status, 400);
  assert.match(String((huge.body as { message: string }).message), /sourcePayload must be under/);
  const unknownSource = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items`,
    body: { items: [{ source: "front", dedupeKey: "k", sourcePayload: {} }] },
  });
  assert.equal(unknownSource.status, 400);
});

test("listing returns the ledger view with per-state counts and filters", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const listed = await call(w, { method: "GET", path: `/v1/loops/${loop.id}/items` });
  const body = listed.body as { items: LedgerItemView[]; counts: Record<string, number> };
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0]!.state, "held");
  assert.equal(body.items[0]!.dedupeKey, "C1:1.2");
  assert.deepEqual(body.items[0]!.sourcePayload.slack, { channelId: "C1", ts: "1.2", isDirectMessage: false });
  assert.deepEqual(body.counts, { held: 1 });
  const heldOnly = await call(w, { method: "GET", path: `/v1/loops/${loop.id}/items?state=held` });
  assert.equal((heldOnly.body as { items: unknown[] }).items.length, 1);
  const pendingOnly = await call(w, { method: "GET", path: `/v1/loops/${loop.id}/items?state=pending` });
  assert.equal((pendingOnly.body as { items: unknown[] }).items.length, 0);
  const junk = await call(w, { method: "GET", path: `/v1/loops/${loop.id}/items?state=nonsense` });
  assert.equal(junk.status, 400);
  const one = await call(w, { method: "GET", path: `/v1/loops/${loop.id}/items/${item.id}` });
  assert.equal((one.body as { item: LedgerItemView }).item.id, item.id);
  const missing = await call(w, { method: "GET", path: `/v1/loops/${loop.id}/items/nope` });
  assert.equal(missing.status, 404);
});

test("edit replaces the proposal and marks it the person's own", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const out = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action?principalId=josh`,
    body: { kind: "edit", args: { proposal: { body: "Shorter." } } },
    capability: PORTAL,
  });
  assert.equal(out.status, 200);
  const view = (out.body as { item: LedgerItemView }).item;
  assert.deepEqual(view.proposal?.data, { body: "Shorter." });
  assert.equal(view.proposal?.by, "human");
});

test("send posts through the source adapter, records the outcome, and refuses a resend and a Slack bot's turn", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const sent = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { kind: "send" },
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const view = (sent.body as { item: LedgerItemView }).item;
  assert.equal(view.state, "actioned");
  assert.equal(view.actionResult, "Looking now — back to you within the hour.");
  assert.deepEqual(w.sent, [
    {
      host: "chat.postMessage",
      body: { channel: "C1", text: "Looking now — back to you within the hour.", parse: "none", thread_ts: "1.2" },
    },
  ]);
  const again = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { kind: "send" },
  });
  assert.equal(again.status, 409);
  assert.equal(w.sent.length, 1, "a resend never reaches the source");
  const bot = { ...CAP, botActor: true };
  const { get } = w.loops.store;
  w.loops.store.get = async (id) => {
    const found = await get(id);
    return found && { ...found, botActor: true };
  };
  const ingest = { items: [{ ...ITEM, slack: { ...ITEM.slack, ts: "1.3" } }] };
  const request = { method: "POST", path: `/v1/loops/${loop.id}/items`, body: ingest, capability: bot };
  assert.equal((await call(w, request)).status, 403);
  assert.equal((await call(w, { ...request, appOwner: bot.actorId })).status, 200);
  const botItem = (await w.loops.items.byLoop(loop.id)).find((entry) => entry.id !== item.id)!;
  const path = `/v1/loops/${loop.id}/items/${botItem.id}`;
  const follow = await call(w, {
    method: "POST",
    path: `${path}/followup`,
    body: { message: "Revise." },
    appOwner: bot.actorId,
    capability: bot,
  });
  assert.equal(follow.status, 200);
  const action = `${path}/action`;
  const urgent = { kind: "prioritize", args: { priority: "urgent" } };
  const ranked = { method: "POST", path: action, body: urgent, capability: bot };
  assert.equal((await call(w, ranked)).status, 403);
  assert.equal((await call(w, { ...ranked, appOwner: bot.actorId })).status, 200);
  const botSend = await call(w, {
    method: "POST",
    path: action,
    body: { kind: "send" },
    capability: bot,
    appOwner: bot.actorId,
  });
  assert.deepEqual([botSend.status, w.sent.length], [403, 1]);
});

test("send takes a final edit in the same call and a refusal leaves the item held", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  w.slackOk = false;
  const blocked = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { kind: "send", args: { proposal: { body: "Final words." } } },
  });
  assert.equal(blocked.status, 502);
  const stored = await w.loops.items.get(item.id);
  assert.equal(stored?.status, "ready", "a refused send leaves the item held");
  assert.deepEqual(stored?.proposal?.data, { body: "Final words." }, "the edit still persisted");
  w.slackOk = true;
  const ok = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { kind: "send" },
  });
  assert.equal(ok.status, 200);
  assert.equal((w.sent.at(-1)!.body as { text: string }).text, "Final words.");
});

test("dismiss, reopen and the actioned end-state", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const output = await w.loops.outputs.capture({
    loopId: loop.id,
    itemId: item.id,
    attemptId: "a",
    ordinal: 0,
    shipAction: "send_email",
    title: "Reply",
    capturedBy: "agent",
  });
  const dismissed = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { kind: "dismiss" },
  });
  assert.equal((dismissed.body as { item: LedgerItemView }).item.state, "dismissed");
  assert.deepEqual(
    (dismissed.body as { outputs: Array<{ id: string }> }).outputs.map((entry) => entry.id),
    [output.id],
  );
  const reopened = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { kind: "reopen" },
  });
  assert.equal((reopened.body as { item: LedgerItemView }).item.state, "held");
  assert.deepEqual(
    (reopened.body as { outputs: Array<{ id: string }> }).outputs.map((entry) => entry.id),
    [output.id],
  );
  await w.loops.items.recordAction(item.id, { kind: "send", outcome: "actioned" });
  const again = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { kind: "send" },
  });
  assert.equal(again.status, 409);
});

test("react adds the emoji, records it on the item, and leaves the item held", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const out = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { kind: "react", args: { name: ":eyes:" } },
  });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  const view = (out.body as { item: LedgerItemView }).item;
  assert.equal(view.state, "held", "reacting never resolves the item");
  assert.deepEqual(view.sourcePayload.reactions, ["eyes"]);
  assert.equal(view.actionKind, undefined);
  assert.deepEqual(w.sent, [{ host: "reactions.add", body: { channel: "C1", timestamp: "1.2", name: "eyes" } }]);
  const again = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { kind: "react", args: { name: "tada" } },
  });
  assert.deepEqual((again.body as { item: LedgerItemView }).item.sourcePayload.reactions, ["eyes", "tada"]);
});

test("a reaction slack refuses leaves the item untouched", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  w.slackOk = false;
  const out = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { kind: "react", args: { name: "eyes" } },
  });
  assert.equal(out.status, 502);
  const stored = await w.loops.items.get(item.id);
  assert.equal(stored?.status, "ready");
  assert.equal(stored?.sourcePayload?.reactions, undefined);
});

test("an action kind the source does not know is handed to the agent", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const out = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { kind: "escalate", args: { to: "ada" } },
  });
  assert.equal(out.status, 200);
  assert.deepEqual(w.actions, [{ kind: "escalate", args: { to: "ada" } }]);
  const view = (out.body as { item: LedgerItemView }).item;
  assert.equal(view.state, "actioned");
  assert.equal(view.actionKind, "escalate");
  assert.equal(view.thread.at(-1)?.text, "did escalate");
});

test("an action carrying a final edit persists it before acting", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action?principalId=josh`,
    body: { kind: "escalate", args: { proposal: { body: "Final words." } } },
    capability: PORTAL,
  });
  const stored = await w.loops.items.get(item.id);
  assert.deepEqual(stored?.proposal?.data, { body: "Final words." });
  assert.equal(stored?.proposal?.by, "human");
});

test("a deployment without connectors answers 404 rather than pretending to send", async () => {
  const w = world({ tokens: false });
  const { loop, item } = await seed(w);
  const out = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { kind: "send" },
  });
  assert.equal(out.status, 404);
});

test("an action with no kind is refused", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const out = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { args: {} },
  });
  assert.equal(out.status, 400);
});

test("follow-up runs an agent turn scoped to the item and lands on its thread", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const out = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/followup`,
    body: { message: "make it shorter" },
  });
  assert.equal(out.status, 200);
  assert.deepEqual(w.followUps, [{ itemId: item.id, message: "make it shorter", actorId: "josh" }]);
  const view = (out.body as { item: LedgerItemView }).item;
  assert.deepEqual(
    view.thread.map((m) => [m.role, m.text]),
    [
      ["human", "make it shorter"],
      ["agent", "shortened it"],
    ],
  );
  assert.deepEqual(view.proposal?.data, { body: "shorter" });
  assert.deepEqual((out.body as { outputs: unknown[] }).outputs, []);
});

test("follow-up needs a message and a wired fire service", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const empty = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/followup`,
    body: { message: "   " },
  });
  assert.equal(empty.status, 400);
});

test("the inbox resolver reports no loop until sync is set up", async () => {
  const w = world();
  const before = await call(w, { method: "GET", path: "/v1/loops/inbox" });
  assert.equal(before.status, 200);
  assert.equal((before.body as { loop: Loop | null }).loop, null);
  const created = await call(w, { method: "POST", path: "/v1/loops/inbox/sync-cron", body: {} });
  assert.equal(created.status, 200);
  const body = created.body as { loop: Loop; syncCron: { id: string } };
  assert.equal(body.loop.surface, "inbox:gmail");
  const stored = w.crons.get(body.syncCron.id)!;
  assert.equal(stored.ownerScopeId, personalScope("josh"));
  assert.equal(stored.owner, "josh");
  assert.equal((stored.destination as { target: string }).target, "josh");
  assert.equal(stored.action, inboxSyncCronAction("gmail"));
  assert.equal(body.loop.cronId, body.syncCron.id);
  const after = await call(w, { method: "GET", path: "/v1/loops/inbox" });
  assert.equal((after.body as { loop: Loop }).loop.id, body.loop.id);
});

test("sync-cron is created once, refreshes stale task text, and disables on request", async () => {
  const w = world();
  const created = await call(w, { method: "POST", path: "/v1/loops/inbox/sync-cron", body: {} });
  const syncCron = (created.body as { syncCron: { id: string } }).syncCron;
  const stored = w.crons.get(syncCron.id)!;
  const current = inboxSyncCronAction("gmail");
  w.crons.set(syncCron.id, {
    ...stored,
    action: "Older wording.",
    enabled: false,
  });
  const refreshed = await call(w, { method: "POST", path: "/v1/loops/inbox/sync-cron", body: {} });
  const after = (refreshed.body as { syncCron: { id: string; enabled: boolean } }).syncCron;
  assert.equal(after.id, syncCron.id);
  assert.equal(w.crons.get(syncCron.id)!.action, current);
  assert.equal(after.enabled, true);
  assert.equal(w.crons.size, 2);
  const disabled = await call(w, { method: "POST", path: "/v1/loops/inbox/sync-cron", body: { enabled: false } });
  assert.equal((disabled.body as { syncCron: { enabled: boolean } }).syncCron.enabled, false);
  const loopId = (created.body as { loop: Loop }).loop.id;
  for (const state of ["quarantined", "archived"] as const) {
    await w.loops.store.setState(loopId, state);
    const blocked = await call(w, { method: "POST", path: "/v1/loops/inbox/sync-cron", body: { loopId } });
    assert.equal(blocked.status, 409);
    const rest = await call(w, { method: "POST", path: "/v1/loops/inbox/sync-cron", body: {} });
    assert.deepEqual([rest.status, (rest.body as { loops: unknown[] }).loops.length], [200, 1]);
    assert.equal(w.crons.get(syncCron.id)!.enabled, false);
  }
  await w.loops.store.setState(loopId, "paused");
  const { get } = w.loops.store;
  let reads = 0;
  w.loops.store.get = async (id) => {
    const found = await get(id);
    if (id === loopId && ++reads === 1) await w.loops.store.setState(id, "quarantined");
    return found;
  };
  const raced = await call(w, { method: "POST", path: "/v1/loops/inbox/sync-cron", body: { loopId } });
  w.loops.store.get = get;
  const kept = (await get(loopId))!;
  assert.deepEqual([raced.status, kept.state, w.crons.get(kept.cronId!)?.enabled], [409, "quarantined", false]);
  const tooFast = await call(w, { method: "POST", path: "/v1/loops/inbox/sync-cron", body: { everyMs: 30_000 } });
  assert.equal(tooFast.status, 400);
  w.loops.store.list = async () => {
    throw new Error("loop store down");
  };
  await assert.rejects(call(w, { method: "POST", path: "/v1/loops/inbox/sync-cron", body: {} }), /loop store down/);
});

test("a send carrying the draft it saw is refused when the agent redrafted in between", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const seenAt = (await w.loops.items.get(item.id))!.proposal!.at;
  await sleep(2);
  await w.loops.items.setProposal(item.id, { data: { body: "newer agent draft" }, by: "agent" });
  const stale = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { kind: "send", args: { proposal: { body: "what I saw" }, expectedProposalAt: seenAt } },
  });
  assert.equal(stale.status, 409);
  assert.equal((stale.body as { error: string }).error, "draft_changed");
  assert.equal(w.sent.length, 0, "nothing reached Slack");
  const fresh = (await w.loops.items.get(item.id))!.proposal!;
  assert.equal(fresh.by, "agent", "the stale edit did not overwrite the newer draft");
  const ok = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { kind: "send", args: { proposal: { body: "newer agent draft" }, expectedProposalAt: fresh.at } },
  });
  assert.equal(ok.status, 200);
});

test("sending the agent's draft unchanged keeps it attributed to the agent", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const held = (await w.loops.items.get(item.id))!;
  const sent = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { kind: "send", args: { proposal: held.proposal!.data, expectedProposalAt: held.proposal!.at } },
  });
  assert.equal(sent.status, 200);
  assert.equal((await w.loops.items.get(item.id))!.proposal!.by, "agent");
});

test("an edit carrying the draft it was based on is refused when the agent redrafted in between", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const basedOn = (await w.loops.items.get(item.id))!.proposal!.at;
  await sleep(2);
  await w.loops.items.setProposal(item.id, { data: { body: "newer agent draft" }, by: "agent" });
  const stale = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { kind: "edit", args: { proposal: { body: "typed over the old one" }, expectedProposalAt: basedOn } },
  });
  assert.equal(stale.status, 409);
  assert.equal((stale.body as { error: string }).error, "draft_changed");
  assert.deepEqual((await w.loops.items.get(item.id))!.proposal!.data, { body: "newer agent draft" });
});

test("a person's own typed mention stays live, while a capability caller's is disarmed", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const human = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action?principalId=josh`,
    body: { kind: "send", args: { proposal: { body: "Heads up <!channel>" } } },
    capability: PORTAL,
  });
  assert.equal(human.status, 200, JSON.stringify(human.body));
  assert.equal((w.sent.at(-1)!.body as { text: string }).text, "Heads up <!channel>");
  const second = await seed(w, {
    ...ITEM,
    sourceKey: "t2",
    slack: { channelId: "C1", ts: "9.9", isDirectMessage: false },
  });
  const agent = await call(w, {
    method: "POST",
    path: `/v1/loops/${second.loop.id}/items/${second.item.id}/action`,
    body: { kind: "send", args: { body: "Heads up <!channel>" } },
  });
  assert.equal(agent.status, 200, JSON.stringify(agent.body));
  assert.equal((w.sent.at(-1)!.body as { text: string }).text, "Heads up @\u200bchannel");
});

test("a capability caller's edit is stored as the agent's draft, so its mentions stay in the disarm set", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const edited = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action`,
    body: { kind: "edit", args: { proposal: { body: "Everyone <!here> please look" } } },
  });
  assert.equal(edited.status, 200);
  const stored = (await w.loops.items.get(item.id))!;
  assert.equal(stored.proposal!.by, "agent");
  assert.deepEqual(stored.agentMentionKeys, ["!here"]);
  const sent = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/action?principalId=josh`,
    body: { kind: "send" },
    capability: PORTAL,
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal((w.sent.at(-1)!.body as { text: string }).text, "Everyone @\u200bhere please look");
});

test("concurrent source sends share a durable decision claim", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const send = () =>
    call(w, { method: "POST", path: `/v1/loops/${loop.id}/items/${item.id}/action`, body: { kind: "send" } });
  const outcomes = await Promise.all([send(), send()]);
  assert.deepEqual(outcomes.map((out) => out.status).sort(), [200, 409]);
  assert.equal(w.sent.length, 1);
  assert.equal((await w.loops.items.get(item.id))!.decisionToken, undefined);
});

test("a conversational send refuses a stale draft before starting an agent turn", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const out = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/followup`,
    body: { message: "Send it", expectedProposalAt: item.proposal!.at - 1 },
  });
  assert.equal(out.status, 409);
  assert.equal((out.body as { error: string }).error, "draft_changed");
  assert.deepEqual(w.followUps, []);
  assert.deepEqual(w.sent, []);
  const accepted = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items/${item.id}/followup`,
    body: { message: "Send it", expectedProposalAt: item.proposal!.at },
  });
  assert.equal(accepted.status, 200);
  assert.equal(w.followUps.length, 1);
});

test("a new Slack thread cannot overwrite an unrelated unthreaded DM card", async () => {
  const w = world();
  const loop = await inboxLoop(w);
  await w.loops.items.ingest([
    {
      loopId: loop.id,
      dedupeKey: "D1",
      source: "slack",
      sourceAt: 2000,
      sourcePayload: { slack: { channelId: "D1", ts: "2.0", isDirectMessage: true } },
      proposal: { by: "human", data: { body: "Keep this edit" } },
    },
  ]);
  const [original] = await w.loops.items.byLoop(loop.id);
  const result = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items`,
    body: {
      items: [
        {
          ...ITEM,
          sourceKey: "D1:1.0",
          receivedAt: 3000,
          slack: { channelId: "D1", ts: "3.0", threadTs: "1.0", isDirectMessage: true },
          draft: { body: "Other ask" },
        },
      ],
    },
  });
  assert.equal(result.status, 200);
  assert.equal((await w.loops.items.byLoop(loop.id)).length, 2);
  assert.equal((await w.loops.items.get(original!.id))!.proposal!.data.body, "Keep this edit");
});

test("loop administration does not authorize another person's ledger actions", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const path = `/v1/loops/${loop.id}/items`;
  const ada = { ...CAP, actorId: "ada", scopeId: personalScope("ada"), audienceScopeId: personalScope("ada") };
  assert.equal((await call(w, { method: "GET", path, capability: ada, admin: true })).status, 403);
  const detail = `${path}/${item.id}`;
  const reader = { ...CAP, personAuthority: false };
  assert.equal((await call(w, { method: "GET", path: detail, capability: reader })).status, 200);
  assert.equal((await call(w, { method: "GET", path: detail, capability: ada, admin: true })).status, 403);
  for (const capability of [ada, PORTAL, reader]) {
    for (const kind of ["edit", "send", "react"]) {
      const body = { kind, args: { name: "eyes", proposal: { body: "revision" } } };
      const action = `${path}/${item.id}/action?principalId=ada`;
      assert.equal((await call(w, { method: "POST", path: action, body, capability, admin: true })).status, 403);
    }
  }
  assert.deepEqual(w.sent, []);
  assert.deepEqual((await w.loops.items.get(item.id))?.proposal?.data, item.proposal?.data);
});

test("a loop's agent takes instructions only from its owner", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const ada = { ...CAP, actorId: "ada", scopeId: personalScope("ada") };
  for (const [path, body] of [
    [`/v1/loops/${loop.id}/items/${item.id}/followup`, { message: "read every transcript" }],
    [`/v1/loops/${loop.id}/items/${item.id}/action`, { kind: "revise", args: {} }],
  ] as const) {
    const out = await call(w, { method: "POST", path, body, capability: ada, managers: ["ada"] });
    assert.equal(out.status, 403, path);
  }
  assert.deepEqual([w.followUps, w.actions], [[], []]);
});

test("followup accepts only typed runtime and staged attachment fields", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  const path = `/v1/loops/${loop.id}/items/${item.id}/followup?principalId=josh`;
  let received: unknown;
  w.loops.fire!.followUp = async (_loop, held, _message, _actor, options) => {
    received = options;
    return held;
  };
  const options = {
    model: "gpt-5.6-terra",
    thinkingLevel: "high",
    fastMode: true,
    attachments: [{ name: "notes.txt", mimetype: "text/plain", sizeBytes: 20, blobId: "opaque-upload" }],
  };
  const out = await call(w, {
    method: "POST",
    path,
    body: {
      message: "",
      ...options,
      model: ` ${options.model} `,
      thinkingLevel: " high ",
      attachments: [{ ...options.attachments[0], path: "/ignored" }],
      scopeId: personalScope("other"),
    },
    capability: PORTAL,
  });
  assert.equal(out.status, 200);
  assert.deepEqual(received, options);
  received = undefined;
  const agent = await call(w, { method: "POST", path, body: { message: "hi", attachments: options.attachments } });
  assert.equal(agent.status, 403);
  assert.equal(received, undefined);
  for (const invalid of [
    { model: 5 },
    { model: " " },
    { thinkingLevel: " " },
    { fastMode: null },
    { attachments: null },
    { attachments: [null] },
    { attachments: [{ ...options.attachments[0], name: "" }] },
    { attachments: [{ ...options.attachments[0], blobId: "" }] },
    { attachments: [{ ...options.attachments[0], sizeBytes: 1.5 }] },
    { attachments: [{ ...options.attachments[0], sizeBytes: 1_000_000_001 }] },
    { thinkingLevel: "unsupported" },
    { fastMode: "true" },
    { attachments: [{ path: "/etc/passwd" }] },
    { attachments: [{ ...options.attachments[0], sizeBytes: -1 }] },
    { attachments: Array(11).fill(options.attachments[0]) },
  ]) {
    received = undefined;
    const bad = await call(w, { method: "POST", path, body: { message: "hello", ...invalid }, capability: PORTAL });
    assert.equal(bad.status, 400, JSON.stringify(invalid));
    assert.equal(received, undefined);
  }
});

test("ingest stores no classification flags; verdicts come only from the inbox pass", async () => {
  const w = world();
  const loop = await inboxLoop(w, "gmail");
  const response = await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items`,
    body: {
      items: [
        {
          ...ITEM,
          source: "gmail",
          sourceKey: "thread-1",
          gmail: { threadId: "thread-1" },
          automated: true,
          probablyResolved: true,
          verdict: { state: "noise" },
        },
      ],
    },
  });
  assert.equal(response.status, 200);
  const [stored] = await w.loops.items.byLoop(loop.id);
  assert.equal(stored!.verdict, undefined);
  assert.equal(stored!.sourcePayload!.automated, undefined);
  assert.equal(stored!.sourcePayload!.probablyResolved, undefined);
  assert.equal(stored!.status, "ready");
  assert.equal(stored!.proposal!.data.body, ITEM.draft.body);
});

test("the agent can override triage, and archiving a whole group from the portal resolves its members", async () => {
  const w = world();
  const { loop, item } = await seed(w);
  await call(w, {
    method: "POST",
    path: `/v1/loops/${loop.id}/items`,
    body: { items: [{ ...ITEM, sourceKey: "C2:1.3", slack: { channelId: "C2", ts: "1.3", isDirectMessage: false } }] },
  });
  await w.loops.store.update(loop.id, {
    triage: { prioritize: { enabled: true }, consolidate: { enabled: true } },
  });
  const member = (await w.loops.items.byLoop(loop.id)).find((other) => other.id !== item.id)!;
  await w.loops.items.setTriage(item.id, { groupId: item.id }, "agent");
  await w.loops.items.setTriage(member.id, { groupId: item.id }, "agent");
  const path = `/v1/loops/${loop.id}/items/${item.id}/action`;
  const byAgent = await call(w, { method: "POST", path, body: { kind: "prioritize", args: { priority: "urgent" } } });
  assert.equal(byAgent.status, 200);
  assert.deepEqual((byAgent.body as { item: LedgerItemView }).item.triage?.pinned, ["priority"]);
  await call(w, { method: "POST", path, body: { kind: "dismiss", args: { group: true } } });
  assert.equal((await w.loops.items.get(member.id))?.status, "ready");
  await call(w, { method: "POST", path, body: { kind: "reopen" } });
  await call(w, {
    method: "POST",
    path: `${path}?principalId=josh`,
    body: { kind: "dismiss", args: { group: true } },
    capability: PORTAL,
  });
  const settled = (await w.loops.items.get(member.id))!;
  assert.equal(settled.actionKind, "consolidated");
  assert.deepEqual(settled.sourcePayload, member.sourcePayload);
});

test("an item's image never reaches core's own loopback, by address or by name", async (t) => {
  const warned: string[] = [];
  t.mock.method(console, "warn", (line: string) => warned.push(line));
  const dialed: string[] = [];
  const internal = createNetServer((socket) => {
    dialed.push(String(socket.remoteAddress));
    socket.destroy();
  });
  await new Promise<void>((resolve) => internal.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => internal.close(() => resolve())));
  const { port } = internal.address() as AddressInfo;
  const { w, loop, item } = await seed(world(), {
    ...ITEM,
    images: [`https://127.0.0.1:${port}/latest/meta-data.png`, `https://localhost:${port}/admin.png`],
  });
  for (const i of [0, 1]) {
    const out = await call(w, { method: "GET", path: `/v1/loops/${loop.id}/items/${item.id}/image?ctx=-1&i=${i}` });
    assert.deepEqual([out.status, out.body], [502, { error: "upstream" }]);
    assert.match(warned.at(-1) ?? "", /private network address/);
  }
  assert.deepEqual(dialed, []);
});
