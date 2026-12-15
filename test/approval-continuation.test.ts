import assert from "node:assert/strict";
import test from "node:test";
import { createApprovalContinuation, createApprovalOutcomeWake } from "../src/triggers/approval-continuation.ts";
import { APPROVAL_SURFACE } from "../src/surfaces/approval-cards.ts";
import { createDeliveryStore } from "../src/delivery/delivery-store.ts";
import { createIdempotencyStore, type IdempotencyRecord } from "../src/idempotency/idempotency-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import type { PendingApprovalRecord, Principal, TurnRequest, TurnResult } from "../src/types.ts";
import type { OrchestratorInput } from "../src/core/orchestrator/types.ts";
import { testMap } from "./support/test-database.ts";
import { newApprovalRecord } from "../src/core/orchestrator/approvals.ts";
import { recoveredApprovalContext } from "../src/slack/lib.ts";

const FIRE: TurnRequest = {
  surface: "cron",
  actor: { externalId: "U_OWNER" },
  conversation: { kind: "dm", threadRef: "cron:c1:k1" },
  text: "set the org model",
  origin: { kind: "automation", fire: true, destination: { type: "principal", target: "U_OWNER" } },
} as TurnRequest;

function setup() {
  const approvals = testMap<PendingApprovalRecord>();
  const runs: TurnRequest[] = [];
  let finished!: () => void;
  const done = new Promise<void>((resolve) => (finished = resolve));
  const deps = {
    deliveries: createDeliveryStore(),
    idempotency: createIdempotencyStore(testMap<IdempotencyRecord>()),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    run: async (req: TurnRequest) => {
      runs.push(req);
      finished();
      return { status: "ok", reply: "done" } as TurnResult;
    },
  };
  const continueApproval = createApprovalContinuation({ ...deps, approvals });
  return { approvals, runs, done, continueApproval, expiredWake: createApprovalOutcomeWake(deps) };
}

test("approving a fire's card continues that fire's session with the decision attached", async () => {
  const { approvals, runs, done, continueApproval } = setup();
  await approvals.put("A1", {
    sessionId: "s1",
    command: "PUT /v1/x",
    createdAt: 1,
    request: FIRE,
  } as PendingApprovalRecord);
  const decision = { requestId: "A1", approved: true, scope: "once" as const };
  assert.deepEqual(await continueApproval(decision, "U_OWNER"), { status: "queued" });
  await done;
  assert.equal(runs[0]?.surface, APPROVAL_SURFACE);
  assert.equal(runs[0]?.conversation.threadRef, "cron:c1:k1");
  assert.deepEqual(runs[0]?.approval, decision);
  assert.equal(runs[0]?.actor.externalId, "U_OWNER");
});

test("only the card's own person can continue it", async () => {
  const { approvals, runs, continueApproval } = setup();
  await approvals.put("A1", { sessionId: "s1", command: "x", createdAt: 1, request: FIRE } as PendingApprovalRecord);
  const result = await continueApproval({ requestId: "A1", approved: true }, "U_OTHER");
  assert.equal(result.status, "refused");
  assert.equal((await continueApproval({ requestId: "missing", approved: true }, "U_OWNER")).status, "refused");
  assert.equal(runs.length, 0);
});

test("an expired card queues one wake when its turn had the person's authority, and none for a fire", async () => {
  const { runs, expiredWake } = setup();
  const request = { ...FIRE, surface: "slack", origin: { kind: "human" }, attachments: [{}] } as TurnRequest;
  const card = { sessionId: "s1", command: "x", request };
  const fired = { ...card, request: FIRE, personAuthority: true };
  assert.equal(await expiredWake("A1", { ...card, personAuthority: true }, "expired note", "expired"), true);
  assert.equal(await expiredWake("A2", fired, "expired note", "expired"), false);
  assert.equal(await expiredWake("A3", card, "expired note", "expired"), false);
  assert.equal(await expiredWake("A2", fired, "declined note", "declined"), true, "a decline is not held back");
  assert.deepEqual(
    runs.map((run) => [run.surface, run.conversation.threadRef, run.text, run.origin, run.idempotencyKey, run.async]),
    [
      ["slack", "cron:c1:k1", "expired note", { kind: "automation" }, "approval:A1:expired", true],
      ["cron", "cron:c1:k1", "declined note", { kind: "automation" }, "approval:A2:declined", true],
    ],
  );
  assert.equal(runs[0]?.attachments, undefined);
});

test("an embedded chat's card wakes on expiry in that client, and a Slack click on it is not credited to it", async () => {
  const { runs, expiredWake } = setup();
  const owner: Principal = { id: "U_OWNER", type: "internal" };
  const input: OrchestratorInput = {
    surface: "web",
    clientSurface: "embedded",
    actor: owner,
    conversation: { kind: "dm", threadRef: "web:U_OWNER:c1", audience: [owner] },
    text: "go",
    origin: { kind: "human" },
  };
  const card = newApprovalRecord({ sessionId: "s1", command: "x" }, input, { session: false, always: false }, true);
  assert.equal(await expiredWake("A1", card, "expired note", "expired"), true);
  assert.deepEqual([runs[0]?.surface, runs[0]?.clientSurface], ["web", "embedded"]);
  const clicked = recoveredApprovalContext(JSON.parse(JSON.stringify(card)), { channel: "D1" });
  assert.deepEqual([clicked?.turn.surface, "clientSurface" in clicked!.turn], ["web", false]);
});
