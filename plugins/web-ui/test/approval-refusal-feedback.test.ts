import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { Agent } from "@earendil-works/pi-agent-core";
import { resolveApproval, runApprovalTurn } from "../src/core-bridge.ts";

const MODEL = { id: "m", api: "anthropic", provider: "anthropic" } as unknown as Model<Api>;

function fakeAgent(): Agent {
  return {
    state: {
      model: MODEL,
      messages: [{ role: "user", content: "resolve merge conflicts on this branch" }],
      isStreaming: false,
    },
  } as unknown as Agent;
}

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

interface RecordedCall {
  url: string;
  body: unknown;
}

function stubApprovalResolve(
  result: Record<string, unknown>,
  calls: RecordedCall[] = [],
  posted: unknown = { status: "queued", runId: "r-1" },
  status = 200,
): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/api/approvals/a-1") && init?.method === "POST") {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return jsonResponse(posted, status);
    }
    if (url.includes("/api/runs/r-1")) {
      return jsonResponse({ status: "done", result, partial: "" });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("an approval decision posts the stored-record endpoint, never a reconstructed turn", async () => {
  const calls: RecordedCall[] = [];
  stubApprovalResolve({ status: "ok", reply: "done — pushed." }, calls);
  await runApprovalTurn(fakeAgent(), { requestId: "a-1", approved: true, scope: "session" }, undefined);
  assert.equal(calls.length, 1);
  const body = calls[0]!.body as { approved?: boolean; scope?: string; idempotencyKey?: string };
  assert.equal(body.approved, true);
  assert.equal(body.scope, "session");
  assert.match(body.idempotencyKey ?? "", /^[0-9a-f-]{36}$/);
});

test("each decision gesture mints a fresh key, so a retry after a failure is never deduped away", async () => {
  const calls: RecordedCall[] = [];
  stubApprovalResolve({ status: "ok", reply: "done." }, calls);
  await runApprovalTurn(fakeAgent(), { requestId: "a-1", approved: true }, undefined);
  await runApprovalTurn(fakeAgent(), { requestId: "a-1", approved: true }, undefined);
  const keys = calls.map((c) => (c.body as { idempotencyKey?: string }).idempotencyKey);
  assert.equal(calls.length, 2);
  assert.notEqual(keys[0], keys[1]);
});

test("a refused approval resume rejects with the refusal reason", async () => {
  stubApprovalResolve({
    status: "refused",
    refusalKind: "model_budget",
    reason: "the model budget for this conversation is spent",
  });
  await assert.rejects(
    runApprovalTurn(fakeAgent(), { requestId: "a-1", approved: true, scope: "once" }, undefined),
    /model budget for this conversation is spent/,
  );
});

test("a completed approval resume resolves quietly", async () => {
  stubApprovalResolve({ status: "ok", reply: "done — pushed." });
  await runApprovalTurn(fakeAgent(), { requestId: "a-1", approved: true, scope: "session" }, undefined);
});

test("a denied approval's refusal is a clean outcome, not an error", async () => {
  stubApprovalResolve({
    status: "refused",
    refusalKind: "approval_denied",
    reason: "approval declined for git push --force",
  });
  await runApprovalTurn(fakeAgent(), { requestId: "a-1", approved: false }, undefined);
});

test("a missing or expired approval record surfaces a visible expiry message", async () => {
  stubApprovalResolve({}, [], { error: "not_found" }, 404);
  await assert.rejects(
    runApprovalTurn(fakeAgent(), { requestId: "a-1", approved: true }, undefined),
    /no longer available/,
  );
});

test("deciding an approval that was already decided resolves quietly with nothing to follow", async () => {
  stubApprovalResolve({}, [], { error: "not_found" }, 404);
  assert.deepEqual(await resolveApproval({ requestId: "a-1", approved: false }), { status: "gone" });
});

test("a synchronous core refusal surfaces its reason, not a bare HTTP status", async () => {
  stubApprovalResolve(
    {},
    [],
    {
      status: "refused",
      refusalKind: "model_budget",
      reason: "the model budget for this conversation is spent",
    },
    403,
  );
  await assert.rejects(
    runApprovalTurn(fakeAgent(), { requestId: "a-1", approved: true }, undefined),
    /model budget for this conversation is spent/,
  );
});

test("a pending_approval response without a run is a visible failure, not quiet success", async () => {
  stubApprovalResolve({}, [], { status: "pending_approval" }, 200);
  await assert.rejects(
    runApprovalTurn(fakeAgent(), { requestId: "a-1", approved: true }, undefined),
    /waiting on a different approval/,
  );
});

test("a pending_approval response carrying a reason surfaces that reason instead of the generic copy", async () => {
  stubApprovalResolve(
    {},
    [],
    { status: "pending_approval", reason: "waiting for another project member to resolve a pending approval" },
    200,
  );
  await assert.rejects(
    runApprovalTurn(fakeAgent(), { requestId: "a-1", approved: true }, undefined),
    /another project member/,
  );
});
