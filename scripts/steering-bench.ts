import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { marked } from "marked";
import { oneShot } from "../src/agent/agent-run.ts";
import type { AuditEvent, AuditLog } from "../src/audit/audit-log.ts";
import { loadConfig } from "../src/config.ts";
import type { DecisionBackend, DecisionRule } from "../src/decisions/decisions.ts";
import { createSteering, parseGuardrails } from "../src/decisions/steer.ts";
import { configRouteOptions, createModelRoutes } from "../src/model/model-route.ts";
import { withTenant } from "../src/tenants/context.ts";
import { personalScope } from "../src/types.ts";
import { errMessage } from "../src/util/errors.ts";
import { outermostJsonObject } from "../src/util/text.ts";
import { readCases, scoreCase, toMessages, type Observed } from "./steering-bench/lib.ts";

const CLASSIFIER_PROMPT = [
  "You are a classifier inside a coding agent's harness. You get a digest of the agent's session and one or",
  "more questions about it, each with named options. For every question, give a probability for each option.",
  'Reply with ONLY a JSON object keyed by question name, e.g. {"q1": {"yes": 0.8, "no": 0.2}}.',
].join("\n");

const args = process.argv.slice(2);
const flag = args.indexOf("--model");
const modelId = flag >= 0 ? args.splice(flag, 2)[1] : undefined;
const wanted = args;

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const pack = parseGuardrails(
  read("../skills-seed/auto-pilot/generic-guardrails.md"),
  "skill auto-pilot, generic-guardrails.md",
);
const documented = marked.lexer(read("../docs/steering.md")).find((t) => t.type === "code" && t.lang === "json");
if (documented?.type !== "code") throw new Error("docs/steering.md has no example steer rule");
const rule: DecisionRule = {
  ...JSON.parse(documented.text),
  mode: "enforce",
  model: { provider: "bench", model: "bench" },
};

const routes = createModelRoutes(configRouteOptions(loadConfig()));
const tenant = withTenant(randomUUID(), (t) => t);
const inTenant = <T>(fn: () => T) => withTenant(tenant.id, fn);
const route = await inTenant(() => routes.utility(modelId));
if (!route) throw new Error("no model is configured to classify with");
let costUsd = 0;
let calls = 0;

const backend: DecisionBackend = {
  async choose({ questions, state, signal }) {
    const prompt = [
      `<session>\n${state}\n</session>`,
      `<questions>\n${JSON.stringify(questions, null, 2)}\n</questions>`,
    ];
    const answer = await oneShot("steeringbench", route.model, route.keys, CLASSIFIER_PROMPT, prompt.join("\n\n"), {
      signal,
      ...(route.gateway ? { modelGateway: route.gateway } : {}),
      recordLlmRequest: (record) => {
        calls += 1;
        costUsd += record.usage?.costUsd ?? 0;
      },
    });
    signal.throwIfAborted();
    const object = outermostJsonObject(answer ?? "");
    if (!object) throw new Error(`the classifier gave no JSON object: ${String(answer).slice(0, 200)}`);
    const parsed = JSON.parse(object) as Record<string, Record<string, unknown>>;
    return Object.fromEntries(
      Object.entries(questions).map(([key, q]) => {
        const given = parsed[key] ?? {};
        const ps = Object.keys(q.options).map((o) => [o, Math.max(0, Number(given[o]) || 0)] as const);
        const total = ps.reduce((s, [, p]) => s + p, 0);
        return [
          key,
          total > 0
            ? Object.fromEntries(ps.map(([o, p]) => [o, p / total]))
            : new Error(`no probabilities for ${key}: ${JSON.stringify(given)}`),
        ];
      }),
    );
  },
};

const cases = readCases(new Set(pack.map((g) => g.id))).filter(
  (c) => !wanted.length || wanted.includes(c.id) || wanted.includes(c.group),
);

async function observe(steps: Parameters<typeof toMessages>[0]): Promise<Observed> {
  const events: AuditEvent[] = [];
  const audit = { record: (_t: unknown, e: AuditEvent) => events.push(e) } as unknown as AuditLog;
  const steering = createSteering({ rules: async () => [rule] }, backend, audit);
  const turn = { tenant, actorId: "bench", scopeLabel: personalScope("bench") };
  const steer = await steering(turn, async () => pack);
  const note = await steer!(toMessages(steps));
  const detail = (action: string) => {
    const e = events.find((x) => x.action === action);
    return e ? { status: e.status, ...(JSON.parse(e.detail ?? "{}") as Record<string, unknown>) } : undefined;
  };
  return { classify: detail("decision.classify"), select: detail("steering.select"), note: note?.text ?? "" };
}

const started = Date.now();
const results = await inTenant(() =>
  Promise.all(
    cases.map(async (c) => {
      try {
        const observed = await observe(c.messages);
        return { id: c.id, group: c.group, ...scoreCase(c, observed), observed };
      } catch (e) {
        return { id: c.id, group: c.group, failed: [errMessage(e)], note: "", picks: [] as string[] };
      }
    }),
  ),
);
for (const r of results) {
  console.log(`${r.failed.length ? "FAIL" : "pass"} ${r.id.padEnd(4)} ${r.note}`);
  for (const failure of r.failed) console.log(`          ${failure}`);
}

const of = (group: string) => results.filter((r) => r.group === group);
const passed = (rs: typeof results) => `${rs.filter((r) => !r.failed.length).length}/${rs.length}`;
const select = of("select");
const meanPicks = select.length ? select.reduce((s, r) => s + r.picks.length, 0) / select.length : 0;
const offTarget = select.reduce(
  (s, r) =>
    s +
    r.picks.filter(
      (id) =>
        !cases
          .find((c) => c.id === r.id)
          ?.want?.flat()
          .includes(id),
    ).length,
  0,
);
const out = join(mkdtempSync(join(tmpdir(), "steering-bench-")), "answers.json");
writeFileSync(out, JSON.stringify({ model: route.model.id, rule, results }, null, 2));
console.log(
  [
    "",
    `classifier ${route.model.id}, ${pack.length} guardrails, ${calls} calls, $${costUsd.toFixed(3)}, ${Math.round((Date.now() - started) / 1000)}s`,
    `select ${passed(select)} (mean ${meanPicks.toFixed(1)} guardrails chosen, ${(offTarget / Math.max(1, select.length)).toFixed(1)} outside want)  ordinary ${passed(of("ordinary"))}  drift ${passed(of("drift"))}`,
    `answers: ${out}`,
  ].join("\n"),
);
if (results.some((r) => r.failed.length)) process.exitCode = 2;
