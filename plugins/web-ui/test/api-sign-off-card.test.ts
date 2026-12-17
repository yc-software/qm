import assert from "node:assert/strict";
import test from "node:test";
import { approvalCall } from "../src/approval-call.ts";
import type { PendingApproval } from "../src/core-bridge.ts";
import { harness } from "./deep-link-boot-fixture.ts";
import { item } from "./item-fixture.ts";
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

async function shown(approvals: PendingApproval[], check: () => void, items: unknown[] = []): Promise<void> {
  const h = await harness({ path: "/s/sess-deep", approvals: () => approvals, items });
  try {
    await h.boot();
    await until(() => document.querySelector(".ac-card, .approval-record") !== null);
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

test("a declined sign-off is remembered by what it asked, like an approved one", () => {
  const { requestId, command, summary, call } = flag("a", "Turn on Bot-first sidebar for Ann Lee", { on: true });
  const decided = (seq: number, body: Record<string, unknown>) =>
    item("ElicitationResponse", {
      seq,
      createdAt: seq,
      elicitId: requestId,
      approved: false,
      body: { command, ...body },
    });
  return shown(
    [],
    () => {
      const records = [...document.querySelectorAll(".approval-record")];
      assert.deepEqual(
        records.map((r) => r.querySelector(".tool-detail")?.textContent?.trim()),
        [summary, summary],
      );
      assert.deepEqual(
        records.map((r) => r.querySelector(".ac-fields")?.textContent?.replace(/\s+/g, " ").trim()),
        ["on true", undefined],
      );
    },
    [decided(1, { summary, call }), decided(2, { summary })],
  );
});

test("a request's path is decoded only where it still reads as the same path", () => {
  const read = (path: string) => approvalCall({ call: { tool: "api_request", input: { method: "GET", path } } })?.tool;
  assert.equal(read("/v1/scopes/org%3Aacme?as=a%3Ab"), "GET /v1/scopes/org:acme?as=a%3Ab");
  assert.equal(read("/v1/files/a%2Fb/c%3Fd/e%20f/%E0"), "GET /v1/files/a%2Fb/c%3Fd/e%20f/%E0");
});
