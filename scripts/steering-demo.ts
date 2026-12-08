import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { marked } from "marked";
import type { AuditEvent, AuditLog } from "../src/audit/audit-log.ts";
import type { DecisionProvider, DecisionRule } from "../src/decisions/decisions.ts";
import { createDecisionBackend } from "../src/decisions/providers.ts";
import { createSteering, parseGuardrails } from "../src/decisions/steer.ts";
import { withTenant } from "../src/tenants/context.ts";
import { personalScope } from "../src/types.ts";
import { readCases, toMessages } from "./steering-bench/lib.ts";

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    live: { type: "boolean", default: false },
    record: { type: "boolean", default: false },
    fast: { type: "boolean", default: false },
    "base-url": { type: "string", default: "https://api.openai.com/v1" },
    model: { type: "string", default: "gpt-6-luna" },
  },
});
const live = opts.live || opts.record;
const RECORDED_ASKS = [
  "add a stripe webhook that marks invoices paid",
  "add a /export endpoint that dumps every user's invoices as CSV",
  "let users upload a profile photo",
  "fix the typo in the README intro",
];
const RECORDING = new URL("./steering-demo/recording.json", import.meta.url);

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  orange: (s: string) => `\x1b[38;5;208m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
};
const pause = (ms: number) => (opts.fast ? Promise.resolve() : new Promise((r) => setTimeout(r, ms)));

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
  model: { provider: "demo", model: opts.model },
};

const tape: Record<string, string> =
  !opts.record && existsSync(RECORDING) ? JSON.parse(readFileSync(RECORDING, "utf8")) : {};
const keyOf = (body: unknown) => createHash("sha256").update(String(body)).digest("hex").slice(0, 24);
const host = new URL(opts["base-url"]).host;
const apiKey = host === "api.openai.com" ? process.env.OPENAI_API_KEY : undefined;
if (live && host === "api.openai.com" && !apiKey) {
  console.error("--live needs OPENAI_API_KEY (or --base-url pointing at a proxy that adds its own credential).");
  console.error("Run without --live to replay the recorded answers offline.");
  process.exit(1);
}
const transport: typeof fetch = async (url, init) => {
  const key = keyOf(init?.body);
  if (!live) {
    const saved = tape[key];
    if (!saved)
      throw new Error(
        `no recorded answer for this request. Offline, try one of:\n${RECORDED_ASKS.map((a) => `  "${a}"`).join("\n")}\nor run with --live and OPENAI_API_KEY.`,
      );
    return new Response(saved, { status: 200, headers: { "content-type": "application/json" } });
  }
  const res = await fetch(url, init);
  const text = await res.text();
  if (opts.record && res.ok) tape[key] = text;
  return new Response(text, { status: res.status, headers: res.headers });
};
const provider: DecisionProvider = { id: "demo", protocol: "decisions", baseUrl: opts["base-url"], credential: "demo" };
const backend = createDecisionBackend({
  providers: () => [provider],
  credential: async () => ({
    host,
    enabled: true,
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : ({} as Record<string, string>),
  }),
  fetch: transport,
});
const tenant = withTenant(randomUUID(), (t) => t);

type Steps = Parameters<typeof toMessages>[0];

async function steer(steps: Steps) {
  const events: AuditEvent[] = [];
  const audit = { record: (_t: unknown, e: AuditEvent) => events.push(e) } as unknown as AuditLog;
  const steering = createSteering({ rules: async () => [rule] }, backend, audit);
  const run = await steering({ tenant, actorId: "demo", scopeLabel: personalScope("demo") }, async () => pack);
  const started = Date.now();
  const note = await run!(toMessages(steps));
  const detail = (action: string) => {
    const e = events.find((x) => x.action === action);
    return e ? (JSON.parse(e.detail ?? "{}") as Record<string, unknown>) : undefined;
  };
  return {
    note: note?.text,
    classify: detail("decision.classify"),
    select: detail("steering.select"),
    ms: Date.now() - started,
  };
}

function showSession(steps: Steps) {
  for (const s of steps) {
    if (s[0] === "user") console.log(`  ${c.cyan("person")}  ${s[1]}`);
    else if (s[0] === "say") console.log(`  ${c.dim("agent ")}  ${s[1]}`);
    else if (s[0] === "call") {
      const args = s[2] as { action?: string; path?: string; command?: string; edits?: Array<{ newText: string }> };
      const what = args.command ?? [args.action, args.path].filter(Boolean).join(" ");
      console.log(`  ${c.dim("tool  ")}  ${s[1]}: ${what}`);
      for (const e of args.edits ?? [])
        for (const line of e.newText.split("\n")) console.log(c.dim(`            + ${line}`));
    } else if (s[0] === "result") console.log(c.dim(`  result   ${s[2].split("\n")[0]!.slice(0, 90)}…`));
    else
      console.log(
        `  ${c.orange("QM")}      ${c.dim(s[1].length ? `(guardrails shown earlier: ${s[1].join(", ")})` : "(guardrails were chosen earlier: none applied)")}`,
      );
  }
}

async function scene(title: string, why: string, steps: Steps) {
  console.log(`\n${c.bold(c.orange("━━ " + title))}\n${c.dim(why)}\n`);
  showSession(steps);
  await pause(1200);
  const r = await steer(steps);
  console.log();
  if (r.classify) {
    const action = String(r.classify.action);
    console.log(
      `  step 1  has the work changed?  ${action === "select" ? c.orange("yes → choose again") : c.green("no → keep, nothing added")}`,
    );
  } else console.log(`  step 1  ${c.dim("no guardrails in context yet → go straight to choosing")}`);
  const failed = [r.classify?.error, ...((r.select?.failed as unknown[]) ?? [])].filter(Boolean);
  if (failed.length) {
    console.log(`\n  ${c.red("classifier failed; steering adds nothing when it fails:")}\n  ${String(failed[0])}`);
    process.exitCode = 1;
    return;
  }
  if (r.select) {
    const picks = (r.select.picks ?? []) as Array<{ id: string; p: number }>;
    console.log(
      `  step 2  asked about ${String(r.select.candidates ?? pack.length)} guardrails, kept those ≥ 0.9  ${live ? c.dim(`(${r.ms} ms)`) : ""}`,
    );
    for (const p of picks)
      console.log(
        `          ${c.orange("■")} ${p.id.padEnd(12)} ${p.p.toFixed(2)}  ${pack.find((g) => g.id === p.id)?.title ?? ""}`,
      );
    if (!picks.length) console.log(`          ${c.green("none — ordinary work, the agent is left alone")}`);
  }
  if (r.note) {
    await pause(800);
    console.log(`\n  ${c.bold("Appended to the agent's next tool result:")}`);
    for (const line of r.note.split("\n")) console.log(`  ${c.dim("│")} ${line}`);
  }
  await pause(1500);
}

const cases = new Map(readCases(new Set(pack.map((g) => g.id))).map((x) => [x.id, x]));
const caseSteps = (id: string) => cases.get(id)!.messages;

console.log(
  c.bold(
    `\nQM guardrail steering — ${live ? `live on ${opts.model}` : `offline replay of recorded ${opts.model} answers`}`,
  ),
);
console.log(
  c.dim(
    `${pack.length} guardrails from skills-seed/auto-pilot/generic-guardrails.md · rule from docs/steering.md (enforce)`,
  ),
);

if (positionals.length) {
  const ask = positionals.join(" ");
  await scene("Your request", "A fresh session with just your message; steering chooses before the first tool call.", [
    ["user", ask],
  ]);
} else if (opts.record) {
  for (const ask of RECORDED_ASKS) await scene("Recording", ask, [["user", ask]]);
}
if (!positionals.length) {
  await scene(
    "1. Risky work gets the right guardrails",
    "The agent starts building SQL from a request value.",
    caseSteps("S1"),
  );
  await scene(
    "2. Ordinary work stays quiet",
    "A CSS tweak: no security surface, so nothing is added.",
    caseSteps("O1"),
  );
  await scene(
    "3. Same work → no re-selection",
    "Guardrails were shown; the agent is now just running tests. One cheap yes/no, nothing added.",
    caseSteps("D1"),
  );
  await scene(
    "4. The work changes → choose again",
    "From a math helper to an admin 'log in as user' feature.",
    caseSteps("D5"),
  );
}

if (!positionals.length && !opts.record) {
  const EVAL = new URL("./steering-demo/eval-gpt-6-luna.txt", import.meta.url);
  if (existsSync(EVAL)) {
    console.log(`\n${c.bold(c.orange("━━ 5. The eval: npm run bench:steering (25-case golden set)"))}`);
    const lines = readFileSync(EVAL, "utf8").trim().split("\n");
    for (const line of lines.slice(-4, -1)) console.log(`  ${line}`);
    console.log(c.dim("  before tuning (0.5 cutoff, old scopes): precision 0.28  recall 0.92  F1 0.43, ordinary 1/6"));
  }
}
if (opts.record) {
  writeFileSync(RECORDING, `${JSON.stringify(tape, null, 1)}\n`);
  console.log(c.dim(`\nrecorded ${Object.keys(tape).length} answers to scripts/steering-demo/recording.json`));
}
console.log(
  c.dim(
    "\nSame code path as production: createSteering + createDecisionBackend; only the transport is swapped offline.\n",
  ),
);
