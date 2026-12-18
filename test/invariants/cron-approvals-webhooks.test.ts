// Invariants: webhook replay and delivery liveness (src/webhooks/*).
// Each test states the invariant, the violating trace, and FAILS on main 03346a7.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createWebhookReceiver } from "../../src/webhooks/webhook-receiver.ts";
import { createWebhookStore } from "../../src/webhooks/webhook-store.ts";
import { createDeliveryStore } from "../../src/delivery/delivery-store.ts";
import { createIdempotencyStore } from "../../src/idempotency/idempotency-store.ts";
import { createIdentityService } from "../../src/identity/identity-service.ts";
import { scopeId, type TurnRequest } from "../../src/types.ts";
import { testMap } from "../support/test-database.ts";

const SECRET = "topsecret";
const DAY = 24 * 60 * 60_000;
// runTrigger is fire-and-forget inside deliver(); wait for the turn (or a quiet period).
const flush = async () => {
  for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 25));
};

function harness(now: () => number = Date.now) {
  const webhooks = createWebhookStore(testMap(), testMap());
  const calls: TurnRequest[] = [];
  const receiver = createWebhookReceiver({
    webhooks,
    deliveries: createDeliveryStore(),
    idempotency: createIdempotencyStore(testMap(), { now }),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    run: async (req) => {
      calls.push(req);
      return { status: "ok", reply: "done" };
    },
  });
  return { webhooks, calls, receiver };
}

const githubReq = (rawBody: string) => ({
  headers: {
    "x-hub-signature-256": "sha256=" + createHmac("sha256", SECRET).update(rawBody).digest("hex"),
    "x-github-event": "push",
    "content-type": "application/json",
  },
  rawBody,
});

// INVARIANT W1 (replay rejection): a verified webhook request that has already been accepted
// is never accepted again. Location: webhook-receiver.ts deliver() + verifiers.ts github/hmac-sha256/token.
// These schemes carry no signed timestamp, so the only replay guard is the idempotency key
// webhook:<id>:sha256(body), which idempotency-store prunes after 14 days.
// TRACE: day 0 GitHub delivers signed body B (202, turn runs) -> attacker or a misbehaving proxy
// stores the request -> day 15 resends byte-identical request -> signature still valid, key pruned
// -> 202 and a second turn runs with the original payload.
test("W1: a captured signed GitHub delivery replayed after 15 days is rejected", async () => {
  let clock = Date.parse("2026-11-01T00:00:00Z");
  const { webhooks, calls, receiver } = harness(() => clock);
  const wh = await webhooks.create({
    ownerScopeId: scopeId("personal", "U1"),
    owner: "U1",
    createdBy: "U1",
    action: "deploy on push",
    verification: { scheme: "github", secret: SECRET },
  });
  const body = JSON.stringify({ ref: "refs/heads/main", after: "abc123" });
  assert.deepEqual(await receiver.deliver(wh.id, githubReq(body)), { status: 202 });
  await flush();
  assert.equal(calls.length, 1);

  clock += 15 * DAY;
  const replay = await receiver.deliver(wh.id, githubReq(body));
  await flush();
  assert.notDeepEqual(replay, { status: 202 }, "a byte-identical replay must not be accepted");
  assert.equal(calls.length, 1, "the replay must not run the webhook's task again");
});

// INVARIANT W2 (at-least-once per distinct delivery): every distinct, authentic delivery the
// sender makes fires the webhook. Location: verifiers.ts token/hmac-sha256/github deliveryId()
// = sha256(rawBody), checked by webhook-receiver.ts deliver() via idempotency.committed().
// TRACE: a token-scheme sender (e.g. an uptime pinger or a no-code tool posting a fixed payload)
// POSTs {"event":"site_down"} at 09:00, the site recovers, and it POSTs the same body again at
// 15:00 -> same deliveryId -> second delivery answered 200 "duplicate" and silently dropped for 14 days.
test("W2: two distinct token-scheme deliveries with the same body six hours apart both fire", async () => {
  let clock = Date.parse("2026-11-01T17:00:00Z");
  const { webhooks, calls, receiver } = harness(() => clock);
  const wh = await webhooks.create({
    ownerScopeId: scopeId("personal", "U1"),
    owner: "U1",
    createdBy: "U1",
    action: "page me when the site is down",
    verification: { scheme: "token", secret: SECRET },
  });
  const req = {
    headers: { "content-type": "application/json" },
    rawBody: '{"event":"site_down"}',
    presentedToken: SECRET,
  };
  assert.deepEqual(await receiver.deliver(wh.id, req), { status: 202 });
  await flush();
  clock += 6 * 60 * 60_000;
  const second = await receiver.deliver(wh.id, req);
  await flush();
  assert.deepEqual(second, { status: 202 }, "the second outage alert must be accepted");
  assert.equal(calls.length, 2, "each alert must run the task");
});
