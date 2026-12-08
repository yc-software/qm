import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

const opts = { "base-url": "https://api.openai.com/v1", protocol: "decisions", model: "gpt-6-luna" };
const wanted: string[] = [];
for (const args = process.argv.slice(2); args.length;) {
  const arg = args.shift()!;
  const name = arg.slice(2) as keyof typeof opts;
  if (arg.startsWith("--") && name in opts) opts[name] = args.shift() ?? "";
  else wanted.push(arg);
}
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

const key = loadConfig().openaiApiKey;
const provider: DecisionProvider = { id: "bench", protocol, baseUrl: opts["base-url"], credential: "bench" };
let calls = 0;
const backend = createDecisionBackend({
  providers: () => [provider],
  credential: async () => ({
    host: new URL(opts["base-url"]).host,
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
      return { id: c.id, group: c.group, failed: [errMessage(e)], note: "", picks: [] as string[] };
    }
  }),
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
writeFileSync(out, JSON.stringify({ provider, rule, results }, null, 2));
console.log(
  [
    "",
    `classifier ${opts.model} (${protocol} at ${opts["base-url"]}), ${pack.length} guardrails, ${calls} calls, ${Math.round((Date.now() - started) / 1000)}s`,
    `select ${passed(select)} (mean ${meanPicks.toFixed(1)} guardrails chosen, ${(offTarget / Math.max(1, select.length)).toFixed(1)} outside want)  ordinary ${passed(of("ordinary"))}  drift ${passed(of("drift"))}`,
    `answers: ${out}`,
  ].join("\n"),
);
if (results.some((r) => r.failed.length)) process.exitCode = 2;
