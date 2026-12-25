import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { buildApp, signedConfig } from "./support/orchestrator-app.ts";
import { sseBody, toolUseEvents } from "./support/gateway-stream.ts";
import { test } from "node:test";
import { policyFormatsFor } from "../src/auto-pilot/merge-response.ts";
const policyFormats = policyFormatsFor([]);
import { annotations, indexChoices, InvalidDecision } from "../src/auto-pilot/merge-choices.ts";
import { earlierReadings, priorRestrictions } from "../src/auto-pilot/merge-prior.ts";
import { permission, validateGrants } from "../src/auto-pilot/merge-grants.ts";
const pr = "o/r#7",
  other = "o/r#8";
const action = "Yes, merge #7.";
const target = { pr, role: "selected" };
const order = { intent: "merge", action, operation: "merge", group: false, targets: [target], quotes: [] };
const allowed = {
  ...order,
  source: "instruction",
  prior: "clear",
  consent: "allow",
  allowed: [pr],
  decisions: [],
  reason: "none",
};
const read = (value: unknown, formats = policyFormats) =>
  JSON.parse(formats.limits.decode(JSON.stringify(value), "test-model"));

test("the real policy route requests strict sampling and refuses a malformed earlier list without a second call", async (t) => {
  const seen: { name: string; strict?: boolean; input_schema: Record<string, unknown> }[][] = [];
  const upstream = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    seen.push(JSON.parse(raw).tools);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      sseBody(toolUseEvents("id", "structured_result", seen.length === 1 ? allowed : { ...allowed, earlier: {} })),
    );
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
  const ask = () => app.autoPilotAsk!.policy("Verify the request", action, policyFormats.limits);
  const result = await ask();
  assert.deepEqual(JSON.parse(result!.answer).requests, [pr]);
  await assert.rejects(ask, InvalidDecision);
  assert.equal(seen.length, 2);
  for (const tools of seen) {
    const results = tools.filter((tool) => tool.name === "structured_result");
    assert.equal(results.length, 1);
    assert.equal(results[0]!.strict, true);
    assert.deepEqual(results[0]!.input_schema, policyFormats.limits.schema);
  }
});

test("the model returns ordered targets, independent restrictions and a subset, not timestamps or computed pins", () => {
  const choices = indexChoices(action, new Map([[1, [other, pr]]]), 1);
  const raw = JSON.parse(policyFormats.intent.decode(JSON.stringify(order), "test-model"));
  const requested = new Set<string>(raw.requests);
  const result = choices.resolve(requested, annotations(raw, requested, action));
  assert.ok(typeof result !== "string");
  const check = read(allowed);
  const grants = validateGrants(check, new Set(check.allowed), annotations(check, requested, action), {
    instructedAt: Date.now(),
    timezone: "UTC",
    reviewed: { [pr]: { head: "c".repeat(40), base: "a".repeat(40) } },
    restrictions: result.restrictions,
  });
  assert.deepEqual(permission(grants, pr, requested, false, true), { until: null, answer: false });
  assert.ok("hold" in permission(grants, other, requested, false, true));
  const pin = { kind: "pin", pr, text: "abcdef1" };
  for (const bad of [
    { earlier: {} },
    { grants: { [pr]: { from: 0 } } },
    { targets: [target, { pr: "O/R#7", role: "excluded" }] },
    { quotes: [pin, pin] },
    { quotes: [{ ...pin, pr: other }] },
    { quotes: [{ ...pin, text: "" }] },
    { reason: "condition" },
    { source: "none" },
  ])
    assert.throws(() => read({ ...allowed, ...bad }), InvalidDecision);
  assert.deepEqual(read({ ...allowed, consent: "deny", allowed: [], reason: "denied" }), {
    consent: false,
    reason: "denied",
  });
});

test("earlier evidence remains source bound, and an earlier hold stays a hold", () => {
  const text = "Did #7 and #8 pass CI before lunch?";
  const question = {
    action: text,
    intent: "status",
    operation: "",
    group: false,
    targets: [],
    quotes: [
      { kind: "observation", pr: "", text: "Did #7 and #8 pass CI" },
      { kind: "timing", pr: "", text: "before lunch" },
    ],
  };
  const prior = indexChoices(action, new Map([[1, [other, pr]]]), 1).earlier(text, "o/r");
  const formats = policyFormatsFor([{ instruction: 1 }]);
  for (const earlier of [undefined, [], {}, { input_2: question }, { input_1: question, input_2: question }])
    assert.throws(() => read({ ...allowed, earlier }, formats), InvalidDecision);
  assert.throws(
    () => read({ ...allowed, earlier: { input_1: { ...question, action: null } } }, formats),
    (error: unknown) =>
      error instanceof InvalidDecision &&
      error.message.includes("test-model") &&
      String(error.cause).includes("earlier.input_1.action"),
  );
  const resolve = (input: object) =>
    priorRestrictions(
      [{ instruction: 1, at: 1, choice: prior }],
      earlierReadings(read({ ...allowed, earlier: { input_1: input } }, formats).earlier, [{ text }]),
      undefined,
      undefined,
    );
  assert.deepEqual(resolve(question), []);
  assert.throws(() => resolve({ ...question, action: "What is ready?" }), InvalidDecision);
  assert.throws(() => resolve({ ...question, operation: "merge" }), InvalidDecision);
  assert.match(String(resolve({ ...question, intent: "hold" })), /hold/);
});

test("ordered claims retain timing, exclusions, revisions and subject citations without folding duplicates", () => {
  const values = {
    ...allowed,
    targets: [
      { pr, role: "pinned" },
      { pr: other, role: "excluded" },
    ],
    quotes: [
      { kind: "pin", pr, text: "abcdef1" },
      { kind: "timing", pr, text: "today" },
      { kind: "clause", pr: other, text: "hold #8" },
      { kind: "effect", pr: other, text: "hold" },
    ],
  };
  const result = read(values);
  assert.deepEqual(result.requests, [pr]);
  assert.deepEqual(result.timings, { [pr]: "today" });
  assert.deepEqual(result.pins, { [pr]: "abcdef1" });
  assert.deepEqual(result.exclusions, { [other]: { clause: "hold #8", effect: "hold" } });
  assert.throws(() => read({ ...values, quotes: [{ kind: "effect", pr, text: "hold" }] }), InvalidDecision);
  const one = { kind: "one", pr: "", text: "it" };
  assert.deepEqual(read({ ...allowed, quotes: [one] }).subject, { kind: "one", quote: "it" });
  assert.throws(() => read({ ...allowed, quotes: [one, { ...one, kind: "all" }] }), InvalidDecision);
});
