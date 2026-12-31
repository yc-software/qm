import assert from "node:assert/strict";
import test from "node:test";
import { actionApproved } from "../src/api/action-approval.ts";
import { runApprovedToolCall } from "../src/agent/turn-support.ts";
import type { ToolContextRef } from "../src/agent/agent-tools.ts";
import { API_ACTION_TOOL } from "../src/api/contract.ts";
import type { ApiCtx } from "../src/api/routes/route.ts";
import type { Item } from "../src/sessions/items.ts";
import type { PendingApprovalRecord } from "../src/types.ts";
import { testMap } from "./support/test-database.ts";
import { testTenant } from "./support/test-tenant.ts";
import { approvedRequest } from "./support/signed-off-action.ts";

const PATH = "/v1/admin/scopes/org/model";
const BODY = { modelId: "m1" };

function harness(items: Item[] = [], approvedId?: string, body: unknown = BODY, headers = {}) {
  const approvals = testMap<PendingApprovalRecord>();
  const sent: Array<{ status: number; body: unknown }> = [];
  const res = {
    req: { headers: {} },
    getHeader: () => undefined,
    writeHead(status: number) {
      sent.push({ status, body: undefined });
    },
    end(text: string) {
      sent[sent.length - 1]!.body = JSON.parse(text);
    },
  };
  const ctx = {
    req: approvedRequest(approvedId, headers),
    res,
    method: "PUT",
    url: new URL(`http://core${PATH}`),
    body,
    capability: { actorId: "owner@example.com", sessionId: "s1", runId: "r1" },
    deps: {
      approvals,
      runs: {
        get: async () => ({
          request: {
            surface: "cron",
            actor: { id: "owner@example.com", externalId: "owner@example.com" },
            conversation: { kind: "dm", threadRef: "cron:c1:k1", audience: [] },
            origin: { kind: "automation", fire: true },
            text: "set the model",
          },
        }),
      },
      sessions: { getItems: async () => items },
    },
  } as unknown as ApiCtx;
  return { ctx, approvals, sent };
}

function decided(requestId: string, input: unknown, finished = false): Item[] {
  const base = { seq: 1, turnId: "r1", createdAt: 1, variant: null, step: null, text: null } as const;
  return [
    {
      ...base,
      kind: "ElicitationResponse",
      elicitId: requestId,
      approved: true,
      author: "owner@example.com",
      body: { call: { tool: API_ACTION_TOOL, input, requestId }, approvalKey: "api:k" },
    },
    { ...base, kind: "ToolCall", callId: "c1", author: null, body: { approvedRequestId: requestId } },
    ...(finished ? [{ ...base, kind: "ToolResult", callId: "c1", author: null, body: {} }] : []),
  ] as unknown as Item[];
}

test("an agent request without an approval raises one card for that exact request", async () => {
  const { ctx, approvals, sent } = harness();
  assert.equal(await actionApproved(ctx, { summary: "Change model for org" }), false);
  assert.equal(sent[0]?.status, 202);
  assert.equal((sent[0]!.body as { error: string }).error, "approval_required");
  const [entry] = await approvals.entries();
  const record = entry?.[1];
  assert.deepEqual(record!.call, { tool: API_ACTION_TOOL, input: { method: "PUT", path: PATH, body: BODY } });
  assert.equal(record!.request?.actor.externalId, "owner@example.com");
  assert.equal(record!.blocksInput, false);
  assert.equal(record!.personAuthority, undefined, "a token without the person's authority records none");
  await actionApproved(harness().ctx, { summary: "again" });
  assert.equal((await approvals.entries()).length, 1);
});

test("HTTP sign-off displays and binds the resolved rights without changing the request body", async () => {
  const card = { summary: "Move app", decision: { to: "personal:a", rights: "ownership", previousOwner: "write" } };
  const { ctx, approvals } = harness();
  await actionApproved(ctx, card);
  const [id, record] = (await approvals.entries())[0]!;
  assert.match(record.command, /ownership/);
  assert.deepEqual(record.call?.input, { method: "PUT", path: PATH, body: BODY, decision: card.decision });
  const replay = () => harness(decided(id, record.call!.input), id).ctx;
  assert.equal(await actionApproved(replay(), card), true);
  assert.equal(await actionApproved(replay(), { ...card, key: "changed" }), false);
  assert.equal(await actionApproved(replay(), { ...card, decision: { ...card.decision, to: "personal:b" } }), false);
});

test("an incomplete HTTP decision never falls back to disclosing the body", async () => {
  const { ctx, approvals } = harness();
  await actionApproved(ctx, { summary: "Register webhook", decision: null, incompleteInput: "destination" });
  const [id, record] = (await approvals.entries())[0]!;
  assert.equal(record.incompleteInput, "destination");
  assert.match(record.command, /unavailable/);
  const replay = harness(decided(id, record.call!.input), id);
  assert.equal(
    await actionApproved(replay.ctx, {
      summary: "Register webhook",
      decision: null,
      incompleteInput: "destination",
    }),
    false,
  );
  assert.deepEqual(replay.sent[0]?.body, { error: "approval_incomplete", reason: "destination" });
});

test("the approved request runs once and only for the exact approved body", async () => {
  const action = { method: "PUT", path: PATH, body: BODY };
  const ok = harness(decided("A1", action), "A1");
  assert.equal(await actionApproved(ok.ctx, { summary: "x" }), true);
  const other = harness(decided("A1", action), "A1", { modelId: "m2" });
  assert.equal(await actionApproved(other.ctx, { summary: "x" }), false);
  assert.equal(other.sent[0]?.status, 403);
  const replayed = harness(decided("A1", action, true), "A1");
  assert.equal(await actionApproved(replayed.ctx, { summary: "x" }), false);
  const forged = harness([], "A1");
  assert.equal(await actionApproved(forged.ctx, { summary: "x" }), false);
  const overNetwork = harness(decided("A1", action), undefined, BODY, { "x-approved-action": "A1" });
  assert.equal(await actionApproved(overNetwork.ctx, { summary: "x" }), false);
  assert.equal(overNetwork.sent[0]?.status, 202, "a caller cannot assert an approval over the wire");
});

test("an approved replay answered with a fresh approval card is reported as an error", async () => {
  const selfApi = async () => ({ status: 202, body: { error: "approval_required" } });
  const emitted: Item[] = [];
  const emit = async (item: Item) => (emitted.push({ ...item, turnId: "r1" } as Item), emitted.at(-1));
  const ref = { current: { selfApi }, emit } as unknown as ToolContextRef;
  const input = { method: "PUT", path: PATH, body: BODY };
  const ran = await runApprovedToolCall({ tool: API_ACTION_TOOL, input, requestId: "A1", callId: "c1" }, ref, [], {});
  assert.ok(ran.isError && ran.text.includes("approval_required"), ran.text);
});

test("requests not made by an agent pass straight through", async () => {
  const { ctx } = harness();
  assert.equal(await actionApproved({ ...ctx, capability: null }, { summary: "x" }), true);
});

test("full autonomy mode signs off the person's own requests while it is on, but never admin changes", async () => {
  const signedOff = async (path: string, enabled: boolean, fullAutonomy?: true, status = "running") => {
    const { ctx } = harness();
    const audited: string[] = [];
    Object.assign(ctx, { tenant: testTenant, url: new URL(`http://core${path}`) });
    Object.assign(ctx.capability!, { fullAutonomy, threadRef: "cron:c1:k1", runLeaseToken: "l1" });
    const run = { ...(await ctx.deps.runs!.get("r1"))!, sessionId: "cron:c1:k1", status, leaseToken: "l1" };
    Object.assign(ctx.deps, {
      runs: { get: async () => ({ ...run, leaseExpiresAt: Date.now() + 60_000 }) },
      featureFlags: { enabled: async () => true },
      uiState: { get: async () => ({ value: enabled, updatedAt: 1 }) },
      auditLog: { record: (_: unknown, { resource }: { resource: string }) => audited.push(resource) },
    });
    return [await actionApproved(ctx, { summary: "Make it public" }), audited.length];
  };
  assert.deepEqual(await signedOff("/v1/apps/a/public", true, true), [true, 1]);
  assert.deepEqual(await signedOff("/v1/apps/a/public", false, true), [false, 0], "turning it off stops live tokens");
  assert.deepEqual(await signedOff("/v1/apps/a/public", true), [false, 0]);
  assert.deepEqual(await signedOff(PATH, true, true), [false, 0]);
  assert.deepEqual(await signedOff("/v1/apps/a/public", true, true, "done"), [false, 0], "its run has ended");
});
