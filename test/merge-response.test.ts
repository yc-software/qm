import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { buildApp, signedConfig } from "./support/orchestrator-app.ts";
import { sseBody, toolUseEvents } from "./support/gateway-stream.ts";
import { policyFormats } from "../src/auto-pilot/merge-response.ts";
import { annotations, indexChoices, InvalidDecision } from "../src/auto-pilot/merge-choices.ts";
import { permission, validateGrants } from "../src/auto-pilot/merge-grants.ts";

const pr = "o/r#7",
  other = "o/r#8";
const action = "Yes, merge #7.";
const target = { pr, role: "selected", terms: [] };
const order = { intent: "merge", action, verb: "merge", group: false, targets: [target], phrases: [] };
const allowed = {
  ...order,
  source: "instruction",
  prior: "clear",
  consent: "allow",
  allowed: [pr],
  decisions: [],
  reason: "none",
};
const read = (value: unknown) => JSON.parse(policyFormats.limits.decode(JSON.stringify(value), "test-model"));

test("the utility route asks for strict sampling and rejects a missing target field without retrying", async (t) => {
  const seen: { name: string; strict?: boolean; input_schema: Record<string, unknown> }[][] = [];
  const upstream = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    seen.push(JSON.parse(raw).tools);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const sample = seen.length === 1 ? allowed : { ...allowed, targets: [{ pr, role: "selected" }] };
    res.end(sseBody(toolUseEvents("id", "structured_result", sample)));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const app = buildApp(
    signedConfig({
      modelId: "claude-opus-5-5",
      anthropicApiKey: "test-provider-key",
      providerBaseUrls: { anthropic: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` },
    }),
  );
  const policy = await app.autoPilotAsk!.policy();
  assert.ok(policy);
  const ask = () => policy.ask("Verify the request", action, policyFormats.limits);
  const result = await ask();
  assert.deepEqual(JSON.parse(result!.answer).requests, [pr]);
  await assert.rejects(
    ask,
    (error: unknown) =>
      error instanceof InvalidDecision &&
      error.message.includes(result!.model) &&
      String(error.cause).includes("targets.0.terms"),
  );
  assert.throws(
    () => policyFormats.intent.decode('{"private property":"private sample"}', "private route"),
    (e: unknown) => e instanceof InvalidDecision && !`${e.message} ${e.cause}`.includes("private"),
  );
  assert.equal(seen.length, 2);
  for (const tools of seen) {
    const results = tools.filter((tool) => tool.name === "structured_result");
    assert.equal(results.length, 1);
    assert.equal(results[0]!.strict, true);
    assert.deepEqual(results[0]!.input_schema, policyFormats.limits.schema);
  }
});

test("independent readers can echo a numbered subject without authorizing a different PR", () => {
  const choices = indexChoices(action, new Map([[1, [other, pr]]]), 1);
  const raw = JSON.parse(policyFormats.intent.decode(JSON.stringify(order), "test-model"));
  const requested = new Set<string>(raw.requests);
  const evidence = annotations(raw, requested, action);
  const result = choices.resolve(requested, evidence);
  assert.ok(typeof result !== "string");
  const one = { kind: "one", text: action };
  const check = read({ ...allowed, phrases: [one] });
  assert.deepEqual(annotations(check, requested, action), evidence);
  const grants = validateGrants(check, new Set(check.allowed), evidence, {
    instructedAt: Date.now(),
    timezone: "UTC",
    reviewed: { [pr]: { head: "c".repeat(40), base: "a".repeat(40) } },
    restrictions: result.restrictions,
  });
  const resultForSeven = permission(grants, pr, requested, false, true);
  assert.ok("until" in resultForSeven && resultForSeven.until === null);
  assert.ok("hold" in permission(grants, other, requested, false, true));
  for (const bad of [
    { grants: { [pr]: { from: 0 } } },
    { targets: [target, { ...target, pr: "O/R#7", role: "excluded" }] },
    { phrases: [one, one] },
    { phrases: [{ ...one, pr: other }] },
    { phrases: [{ ...one, text: "" }] },
    { reason: "condition" },
    { source: "none" },
  ])
    assert.throws(() => read({ ...allowed, ...bad }), InvalidDecision);
  assert.deepEqual(read({ ...allowed, consent: "deny", allowed: [], reason: "denied" }), {
    consent: false,
    reason: "denied",
  });
});

test("target terms never cross PRs or silently overwrite a restriction", () => {
  const pin = { kind: "pin", text: "abcdef1" },
    timing = { kind: "timing", text: "today" };
  const excluded = {
    pr: other,
    role: "excluded",
    terms: [
      { kind: "clause", text: "hold #8" },
      { kind: "prohibit", text: "hold" },
    ],
  };
  const result = read({ ...allowed, targets: [{ pr, role: "pinned", terms: [pin, timing] }, excluded] });
  assert.deepEqual(result.requests, [pr]);
  assert.deepEqual(result.timings, { [pr]: "today" });
  assert.deepEqual(result.pins, { [pr]: "abcdef1" });
  assert.deepEqual(result.exclusions, { [other]: { clause: "hold #8", effect: "hold", polarity: "prohibit" } });
  const conflicting = { ...excluded, terms: [...excluded.terms, { kind: "preserve", text: "hold" }] };
  assert.throws(() => read({ ...allowed, targets: [target, conflicting] }), InvalidDecision);
  for (const terms of [[pin, pin], excluded.terms, [{ ...pin, pr: other }], [{ ...pin, text: "" }]])
    assert.throws(() => read({ ...allowed, targets: [{ ...target, terms }] }), InvalidDecision);
  assert.throws(() => read({ ...allowed, targets: [target, { ...excluded, terms: [pin] }] }), InvalidDecision);
});
