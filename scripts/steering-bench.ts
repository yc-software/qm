import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { marked } from "marked";
import type { AuditEvent, AuditLog } from "../src/audit/audit-log.ts";
import { loadConfig } from "../src/config.ts";
import { DECISION_PROTOCOLS, type DecisionProvider, type DecisionRule } from "../src/decisions/decisions.ts";
import { createDecisionBackend } from "../src/decisions/providers.ts";
import { createSteering, parseGuardrails } from "../src/decisions/steer.ts";
import { withTenant } from "../src/tenants/context.ts";
import { personalScope } from "../src/types.ts";
import { errMessage } from "../src/util/errors.ts";
import { readCases, scoreCase, toMessages, type Observed } from "./steering-bench/lib.ts";

const { values: opts, positionals: wanted } = parseArgs({
  allowPositionals: true,
  options: {
    "base-url": { type: "string", default: "https://api.openai.com/v1" },
    protocol: { type: "string", default: "decisions" },
    model: { type: "string", default: "gpt-luna-latest" },
  },
});
const protocol = DECISION_PROTOCOLS.find((p) => p === opts.protocol);
if (!protocol) throw new Error(`--protocol must be one of ${DECISION_PROTOCOLS.join(", ")}`);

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
  model: { provider: "bench", model: opts.model },
};

const host = new URL(opts["base-url"]).host;
const key = host === "api.openai.com" ? loadConfig().openaiApiKey : undefined;
const provider: DecisionProvider = { id: "bench", protocol, baseUrl: opts["base-url"], credential: "bench" };
let calls = 0;
const backend = createDecisionBackend({
  providers: () => [provider],
  credential: async () => ({
    host,
    enabled: true,
    headers: key ? { authorization: `Bearer ${key}` } : ({} as Record<string, string>),
  }),
  fetch: (url, init) => {
    calls += 1;
    return fetch(url, init);
  },
});
const tenant = withTenant(randomUUID(), (t) => t);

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
const results = await Promise.all(
  cases.map(async (c) => {
    try {
      const observed = await observe(c.messages);
      return { id: c.id, group: c.group, ...scoreCase(c, observed), observed };
    } catch (e) {
      const none: string[] = [];
      return { id: c.id, group: c.group, failed: [errMessage(e)], note: "", picks: none, tp: none, fp: none, fn: none };
    }
  }),
);
for (const r of results) {
  console.log(`${r.failed.length ? "FAIL" : "pass"} ${r.id.padEnd(4)} ${r.note}`);
  for (const failure of r.failed) console.log(`          ${failure}`);
}

const of = (group: string) => results.filter((r) => r.group === group);
const passed = (rs: typeof results) => `${rs.filter((r) => !r.failed.length).length}/${rs.length}`;
const count = (key: "tp" | "fp" | "fn") => results.reduce((s, r) => s + r[key].length, 0);
const [tp, fp, fn] = [count("tp"), count("fp"), count("fn")];
const precision = tp / Math.max(1, tp + fp);
const recall = tp / Math.max(1, tp + fn);
const f1 = (2 * precision * recall) / Math.max(Number.EPSILON, precision + recall);
const out = join(mkdtempSync(join(tmpdir(), "steering-bench-")), "answers.json");
writeFileSync(out, JSON.stringify({ provider, rule, results }, null, 2));
console.log(
  [
    "",
    `classifier ${opts.model} (${protocol} at ${opts["base-url"]}), ${pack.length} guardrails, ${calls} calls, ${Math.round((Date.now() - started) / 1000)}s`,
    `precision ${precision.toFixed(2)}  recall ${recall.toFixed(2)}  F1 ${f1.toFixed(2)}  (${tp} right, ${fp} wrongly chosen, ${fn} missed)`,
    `cases exactly right: select ${passed(of("select"))}  ordinary ${passed(of("ordinary"))}  drift ${passed(of("drift"))}`,
    `answers: ${out}`,
  ].join("\n"),
);
if (results.some((r) => r.failed.length)) process.exitCode = 2;
