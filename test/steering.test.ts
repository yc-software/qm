import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { steeringCheckpoints } from "../src/agent/steering.ts";
import type { AuditEvent, AuditLog } from "../src/audit/audit-log.ts";
import type { DecisionBackend, DecisionRule } from "../src/decisions/decisions.ts";
import {
  builtInSteerRule,
  createSteering,
  parseGuardrails,
  type Guardrail,
  type Steer,
} from "../src/decisions/steer.ts";
import { personalScope } from "../src/types.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

const pack = parseGuardrails(
  readFileSync(new URL("../skills-seed/auto-pilot/generic-guardrails.md", import.meta.url), "utf8"),
  "skill auto-pilot, generic-guardrails.md",
);
const rules = pack.slice(0, 4);

const rule = (mode: DecisionRule["mode"]): DecisionRule => ({
  id: "steer-guardrails",
  hook: "steer",
  question: "Has the work changed?",
  options: {
    same: { description: "same work", action: "keep" },
    changed: { description: "different work", action: "select" },
  },
  model: { provider: "gw", model: "classifier" },
  mode,
  onError: "same",
});

function harness(mode: DecisionRule["mode"], answer: (key: string, question: string) => Record<string, number>) {
  const calls: Array<{ keys: string[]; state: string }> = [];
  const events: AuditEvent[] = [];
  const backend: DecisionBackend = {
    async choose({ questions, state }) {
      calls.push({ keys: Object.keys(questions), state });
      return Object.fromEntries(Object.entries(questions).map(([k, q]) => [k, answer(k, q.question)]));
    },
  };
  const audit = { record: (_t: unknown, e: AuditEvent) => events.push(e) } as unknown as AuditLog;
  const steering = createSteering({ rules: async () => [rule(mode)] }, backend, audit);
  const turn = { tenant, actorId: "u1", scopeLabel: personalScope("u1"), sessionId: "s1" };
  return { calls, events, start: () => steering(turn, async (): Promise<Guardrail[]> => rules) };
}

const user = (text: string) => ({ role: "user", content: text });
const result = (guides: string[]) => ({ role: "toolResult", toolName: "code", content: "ok", details: { guides } });
const yesFor = (ids: string[]) => (_key: string, question: string) =>
  ids.some((id) => question.includes(`guardrail ${id},`)) ? { yes: 0.9, no: 0.1 } : { yes: 0.1, no: 0.9 };

test("the pack in the auto-pilot skill parses into rules with what to do and never do", () => {
  assert.equal(pack.length, 43);
  assert.deepEqual(pack[0], {
    id: "SC-ACCESS-1",
    title: "Authorize every record loaded by a supplied identifier",
    severity: "high",
    appliesTo: "code that loads a record by an id, slug or key from a request, message or job argument",
    do: "load it through the caller's own scope, or run the project's authorization check before reading, returning or changing it.",
    never: "fetch by a supplied identifier and use the record unchecked.",
    source: "skill auto-pilot, generic-guardrails.md",
  });
});

test("without a steer rule nothing is checked", async () => {
  const steering = createSteering({ rules: async () => [] }, {} as DecisionBackend, {} as AuditLog);
  assert.equal(await steering({ tenant, scopeLabel: personalScope("u1") }, async () => rules), undefined);
});

test("the first checkpoint chooses guardrails without asking whether the work changed", async () => {
  const h = harness("enforce", yesFor([rules[1]!.id, rules[3]!.id]));
  const note = await (await h.start())!([user("add an export endpoint")]);
  assert.deepEqual(
    h.calls.map((c) => c.keys),
    [["g0", "g1", "g2", "g3"]],
  );
  assert.deepEqual(note?.guides, ["guardrails chosen", `guardrail ${rules[1]!.id}`, `guardrail ${rules[3]!.id}`]);
  assert.ok(note!.text.startsWith("[guardrails for this work, chosen by QM from skill auto-pilot"));
  assert.ok(note!.text.includes(`${rules[1]!.id} (${rules[1]!.severity}) ${rules[1]!.title}\nDo: ${rules[1]!.do}`));
  const [select] = h.events.filter((e) => e.action === "steering.select");
  assert.equal(select?.status, "injected");
  assert.equal(JSON.parse(select!.detail!).trigger, "first");
});

test("later checkpoints ask whether the work changed and only offer guardrails not yet in context", async () => {
  const shown = [user("add an export endpoint"), result(["guardrails chosen", `guardrail ${rules[0]!.id}`])];
  const keep = harness("enforce", () => ({ same: 0.8, changed: 0.2 }));
  assert.equal(await (await keep.start())!([...shown, user("run the tests")]), undefined);
  assert.equal(await (await keep.start())!(shown), undefined);
  assert.deepEqual(
    keep.calls.map((c) => c.keys),
    [["steer-guardrails"]],
  );
  assert.match(keep.calls[0]!.state, new RegExp(`- ${rules[0]!.id} `));

  const change = harness("enforce", (key): Record<string, number> =>
    key === "steer-guardrails" ? { same: 0.1, changed: 0.9 } : { yes: 0.95, no: 0.05 },
  );
  const note = await (await change.start())!([...shown, user("now let people upload files")]);
  assert.deepEqual(
    change.calls.map((c) => c.keys),
    [["steer-guardrails"], ["g0", "g1", "g2"]],
  );
  assert.equal(note?.guides.length, 4);
  assert.equal(note?.guides.includes(`guardrail ${rules[0]!.id}`), false);
});

test("guardrails the agent already read in the skill are named, not repeated", async () => {
  const h = harness("enforce", yesFor([rules[0]!.id]));
  const read = {
    role: "assistant",
    content: [
      {
        type: "toolCall",
        name: "skills",
        arguments: { action: "read", name: "auto-pilot", path: "generic-guardrails.md" },
      },
    ],
  };
  const note = await (await h.start())!([user("add an export endpoint"), read]);
  assert.ok(note!.text.endsWith(`\n${rules[0]!.id} (${rules[0]!.severity}) ${rules[0]!.title}`));
});

test("without a saved steer rule the built-in rule steers on the deployment's classifier and shows the guardrails", async () => {
  const models: string[] = [];
  const backend: DecisionBackend = {
    async choose({ questions, model }) {
      models.push(`${model.provider}/${model.model}`);
      return Object.fromEntries(Object.keys(questions).map((k) => [k, { yes: 0.9, no: 0.1 }]));
    },
  };
  const audit = { record: () => {} } as unknown as AuditLog;
  const steering = createSteering({ rules: async () => [] }, backend, audit, async () => builtInSteerRule("utility"));
  const steer = await steering({ tenant, scopeLabel: personalScope("u1") }, async () => rules);
  const note = await steer!([user("add an export endpoint")]);
  assert.equal(note?.guides.length, rules.length + 1);
  assert.deepEqual(models, ["steer-gateway/utility"]);
});

test("a failed classifier shows nothing, leaves its error in the audit log, and is not retried until the work changes", async () => {
  const backend: DecisionBackend = {
    async choose() {
      throw new Error("classifier HTTP 503");
    },
  };
  const events: AuditEvent[] = [];
  const steering = createSteering({ rules: async () => [rule("enforce")] }, backend, {
    record: (_t: unknown, e: AuditEvent) => events.push(e),
  } as unknown as AuditLog);
  const steer = await steering({ tenant, scopeLabel: personalScope("u1") }, async () => rules);
  assert.deepEqual(await steer!([user("add an export endpoint")]), { text: "", guides: ["guardrails chosen"] });
  assert.equal(events[0]?.status, "error");
  assert.match(JSON.parse(events[0]!.detail!).failed[0], /classifier HTTP 503/);
});

test("a tool result waits a bounded time for guardrails being chosen, never for a check that keeps", async () => {
  const note = { text: "[guardrails]", guides: ["guardrails chosen"] };
  let release!: () => void;
  const choosing: Steer = async (_messages, selecting) => {
    selecting?.();
    await new Promise<void>((resolve) => (release = resolve));
    return note;
  };
  const chosen = steeringCheckpoints(choosing, () => []);
  chosen.start();
  const taken = chosen.take();
  release();
  assert.deepEqual(await taken, note);

  const slow = steeringCheckpoints(choosing, () => [], undefined, 10);
  slow.start();
  assert.equal(await slow.take(), undefined);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await slow.take(), note);

  const asking = steeringCheckpoints(
    () => new Promise(() => {}),
    () => [],
  );
  asking.start();
  assert.equal(await asking.take(), undefined);
});
