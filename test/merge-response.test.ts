import "./support/auto-fake-sprites.ts";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { buildApp, signedConfig } from "./support/orchestrator-app.ts";
import { sseBody, toolUseEvents } from "./support/gateway-stream.ts";
import { policyFormatsFor } from "../src/auto-pilot/merge-response.ts";
import { earlierReadings, priorRestrictions } from "../src/auto-pilot/merge-prior.ts";
import { annotations, indexChoices, InvalidDecision } from "../src/auto-pilot/merge-choices.ts";
import { permission, validateGrants } from "../src/auto-pilot/merge-grants.ts";

const policyFormats = policyFormatsFor([]);
const pr = "o/r#7",
  other = "o/r#8";
const action = "Yes, merge #7.";
const target = { pr, role: "selected", terms: [] };
const order = { intent: "instruction", action, directiveVerb: "merge", group: false, targets: [target], phrases: [] };
const allowed = {
  ...order,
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
    { earlier: {} },
    { grants: { [pr]: { from: 0 } } },
    { targets: [target, { ...target, pr: "O/R#7", role: "excluded" }] },
    { phrases: [one, one] },
    { phrases: [{ ...one, pr: other }] },
    { phrases: [{ ...one, text: "" }] },
    { reason: "condition" },
    { source: "none" },
    { intent: "answer" },
    { directiveVerb: null },
  ])
    assert.throws(() => read({ ...allowed, ...bad }), InvalidDecision);
  assert.deepEqual(read({ ...allowed, consent: "deny", allowed: [], reason: "denied" }), {
    consent: false,
    reason: "denied",
  });
});

test("each earlier receipt needs its own observation or order, even with gaps in the sequence", () => {
  const first = "Did #7 and #8 pass CI before lunch?";
  const neutral = { ...order, directiveVerb: null, targets: [] };
  const observed = { ...neutral, instruction: 1, intent: "inquiry", action: first };
  const previous = { instruction: 3, ...order };
  const formats = policyFormatsFor([
    { instruction: 1, text: first },
    { instruction: 3, text: action },
  ]);
  assert.deepEqual(formats.limits.schema, policyFormatsFor([{ instruction: 5, text: action }]).limits.schema);
  const readPrevious = (earlier: unknown) =>
    JSON.parse(formats.limits.decode(JSON.stringify({ ...allowed, earlier }), "test-model")).earlier;
  for (const invalid of [
    undefined,
    [],
    {},
    [observed],
    [observed, previous, previous],
    [observed, observed],
    [previous, observed],
    [{ ...observed, targets: [target] }, previous],
    [{ ...observed, action: "Different inquiry" }, previous],
    [{ ...observed, orders: [order] }, previous],
    [observed, { ...previous, veto: true }],
    [observed, { ...previous, kind: "inquiry" }],
    [observed, { ...previous, intent: undefined }],
    [observed, { ...previous, targets: [] }],
    [observed, { ...previous, intent: "inquiry" }],
    [observed, { ...previous, action: undefined }],
    [observed, { instruction: 3, veto: false, orders: [order] }],
  ])
    assert.throws(() => readPrevious(invalid), InvalidDecision);
  for (const orders of [[], [order, order]])
    assert.throws(() => readPrevious([observed, { ...previous, orders }]), InvalidDecision);
  const index = indexChoices(action, new Map([[1, [other, pr]]]), 1);
  const verify = (input: object) =>
    priorRestrictions(
      [
        { instruction: 1, times: [1, 2], choice: index.earlier(first, "o/r") },
        { instruction: 3, times: [3, 4], choice: index.earlier(action, "o/r") },
      ],
      earlierReadings(readPrevious([input, previous]), [{ text: first }, { text: action }]),
      undefined,
      undefined,
    );
  assert.deepEqual(
    verify(observed),
    [3, 4].map((at) => ({ instruction: at, at, restrictions: { [pr]: { timing: null, pin: null } } })),
  );
  assert.throws(() => verify({ ...observed, inquiry: "Did CI pass?" }), InvalidDecision);
  assert.match(String(verify({ ...observed, intent: "hold" })), /hold/);
  const assent = { ...allowed, action: "Yes, please do", intent: "answer", decisions: ["merge"], directiveVerb: null };
  const proposal = { ref: pr, reply: assent.action };
  const withProposal = (value: unknown) =>
    JSON.parse(policyFormatsFor([], proposal).limits.decode(JSON.stringify(value), "test-model"));
  assert.equal(withProposal(assent).source, "answer");
  assert.throws(() => withProposal({ ...assent, directiveVerb: "merge" }), InvalidDecision);
  assert.throws(() => read(assent), InvalidDecision);
  const priorCheck = policyFormatsFor([{ instruction: 1, text: first }]);
  const withStatus = (row: unknown) =>
    JSON.parse(priorCheck.limits.decode(JSON.stringify({ ...allowed, earlier: [row] }), "test-model")).earlier;
  assert.deepEqual(withStatus(observed), ["status"]);
  assert.deepEqual(withStatus({ ...observed, intent: "hold" }), ["hold"]);
  for (const veto of [false, true]) assert.throws(() => withStatus({ instruction: 1, veto }), InvalidDecision);
  const hold = { ...observed, intent: "hold", action: "Hold merges" };
  const veto = { ...neutral, intent: "unclear", earlier: [hold] };
  const full = policyFormatsFor([{ instruction: 1, text: "Hold merges" }]);
  assert.deepEqual(JSON.parse(full.intent.decode(JSON.stringify(veto), "test-model")).earlier, ["hold"]);
  const ask = { ...allowed, ...veto, allowed: [], consent: "ask", prior: "unresolved", reason: "scope" };
  assert.deepEqual(JSON.parse(full.limits.decode(JSON.stringify(ask), "test-model")).earlier, ["hold"]);
  assert.throws(() => withStatus({ ...previous, instruction: 1 }), InvalidDecision);
  const before = { ...order, intent: "answer", directiveVerb: null, action: "Sounds good" };
  const answers = policyFormatsFor([{ instruction: 1, text: before.action }], proposal);
  const claim = { ...assent, earlier: [{ instruction: 1, ...before }] };
  const agreed = JSON.parse(answers.limits.decode(JSON.stringify(claim), "test-model"));
  const proof = earlierReadings(agreed.earlier, [{ text: before.action }]);
  const bare = { instruction: 1, ...before, targets: [] };
  const reply = { ...before, targets: [], action: assent.action, earlier: [bare] };
  const recover = (value: unknown) => JSON.parse(answers.intent.decode(JSON.stringify(value), "test-model"));
  const response = recover({ ...reply, proposedPull: pr });
  assert.deepEqual(response.requests, [pr]);
  assert.deepEqual(earlierReadings(response.earlier, [{ text: before.action }]), proof);
  for (const mismatch of [
    reply,
    { ...reply, proposedPull: null },
    { ...reply, proposedPull: other },
    { ...reply, proposedPull: pr, targets: [{ ...target, pr: other }] },
    { ...reply, proposedPull: pr, action: "Yes" },
  ])
    assert.throws(() => recover(mismatch), InvalidDecision);
  const differentOffer = policyFormatsFor([], { ref: other, reply: action });
  assert.deepEqual(
    JSON.parse(differentOffer.intent.decode(JSON.stringify({ ...order, proposedPull: other }), "test-model")).requests,
    [pr],
  );
  const namedOnce = { ...assent, targets: [], earlier: [bare] };
  const check = (update: object) =>
    JSON.parse(answers.limits.decode(JSON.stringify({ ...namedOnce, ...update }), "test-model"));
  assert.deepEqual(check({}).requests, [pr]);
  assert.deepEqual(earlierReadings(check({}).earlier, [{ text: before.action }]), proof);
  for (const contradict of [
    { allowed: [] },
    { allowed: [other] },
    { allowed: [pr, other] },
    { decisions: ["merge", "other"] },
    { group: true },
    { action: "Yes" },
    { intent: "instruction", directiveVerb: "do" },
    { prior: "unresolved" },
  ])
    assert.throws(() => check(contradict), InvalidDecision);
  const interpret = (row: object, current = target) =>
    JSON.parse(answers.limits.decode(JSON.stringify({ ...assent, targets: [current], earlier: [row] }), "test-model"));
  assert.deepEqual(earlierReadings(interpret(bare).earlier, [{ text: before.action }]), proof);
  assert.throws(() => interpret(bare, { ...target, pr: other }), InvalidDecision);
  for (const bad of [
    { action: "Sounds" },
    { directiveVerb: "do" },
    { group: true },
    { intent: "instruction" },
    { phrases: [{ kind: "all", text: "good" }] },
  ])
    assert.throws(() => interpret({ ...bare, ...bad }), InvalidDecision);
  const originals = [{ instruction: 1, times: [1], choice: index.earlier(before.action, "o/r") }];
  assert.ok(Array.isArray(priorRestrictions(originals, proof, pr, undefined)));
  for (const absent of [other, undefined])
    assert.equal(typeof priorRestrictions(originals, proof, absent, undefined), "string");
  assert.throws(() => earlierReadings(agreed.earlier, [{ text: "Leave it open" }]), InvalidDecision);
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
