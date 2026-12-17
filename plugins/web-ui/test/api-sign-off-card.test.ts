import assert from "node:assert/strict";
import test from "node:test";
import { approvalCall } from "../src/approval-call.ts";
import type { PendingApproval } from "../src/core-bridge.ts";
import { harness } from "./deep-link-boot-fixture.ts";
import { until } from "./until.ts";

const PATH = "/v1/admin/scopes/org%3Aacme/feature-flags";
const flag = (requestId: string, summary: string, body: Record<string, unknown>): PendingApproval => ({
  requestId,
  command: `PUT ${PATH}`,
  reason: "Needs your sign-off",
  summary,
  call: { tool: "api_request", input: { method: "PUT", path: PATH, body } },
});
const texts = (selector: string): string[] =>
  [...document.querySelectorAll(`.ac-card ${selector}`)].map((el) => el.textContent?.trim() ?? "");

async function shown(approvals: PendingApproval[], check: () => void): Promise<void> {
  const h = await harness({ path: "/s/sess-deep", approvals: () => approvals });
  try {
    await h.boot();
    await until(() => document.querySelector(".ac-card") !== null);
    check();
  } finally {
    await h.close();
  }
}

test("an API sign-off names its request once and each call in the route's words", () => {
  const hidden = { featureName: "bot-first", scopeId: "personal:[redacted]", on: true };
  const calls = [
    flag("a", "Turn on Bot-first sidebar for Ann Lee", hidden),
    flag("b", "Turn on Bot-first sidebar for Bo Chen", hidden),
  ];
  return shown(calls, () => {
    assert.deepEqual(texts(".ac-head .ac-tool"), ["PUT /v1/admin/scopes/org:acme/feature-flags"]);
    assert.deepEqual(
      texts(".ac-item-title"),
      calls.map((call) => call.summary),
    );
    assert.deepEqual(texts(".ac-preview"), [], "arguments every call shares are not repeated on each row");
  });
});

test("calls that share the route's sentence show it once, over what differs", () => {
  const change = "Change feature-flags for org:acme";
  const body = { featureName: "bot-first", scopeId: "personal:ann" };
  return shown([flag("a", change, { ...body, on: true }), flag("b", change, { ...body, on: false })], () => {
    assert.deepEqual(texts(".ac-title"), [change]);
    assert.deepEqual(texts(".ac-item-title"), []);
    assert.deepEqual(texts(".ac-preview"), ["on: true", "on: false"]);
  });
});

test("a request's path is decoded only where it still reads as the same path", () => {
  const tool = (path: string, body?: unknown) =>
    approvalCall({ call: { tool: "api_request", input: { method: "DELETE", path, ...(body ? { body } : {}) } } });
  assert.deepEqual(tool("/v1/scopes/org%3Aacme?as=a%3Ab", ["x"]), {
    tool: "DELETE /v1/scopes/org:acme?as=a%3Ab",
    via: null,
    args: { body: ["x"] },
  });
  assert.equal(tool("/v1/files/a%2Fb/c%3Fd/e%20f/%E0")?.tool, "DELETE /v1/files/a%2Fb/c%3Fd/e%20f/%E0");
});
