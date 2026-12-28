import { tierOf } from "../../src/auto-pilot/tier.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DATA = fileURLToPath(new URL(".", import.meta.url));
const SKILL = fileURLToPath(new URL("../../skills-seed/auto-pilot/", import.meta.url));
const REPO_NAME = "acme/tenant-dashboard";
const IDENTITY = {
  GIT_AUTHOR_NAME: "Bench",
  GIT_AUTHOR_EMAIL: "bench@example.com",
  GIT_COMMITTER_NAME: "Bench",
  GIT_COMMITTER_EMAIL: "bench@example.com",
};

export type Label = "needs-human" | "review";

export interface ReplayPlan {
  outcome?: "held" | "merged";
  label?: Label;
  risks?: string[];
  setup?: boolean;
  memory?: string[];
  copy?: { path: string; lines: number };
  rules?: unknown[];
  read?: string[];
}

export interface BenchCase {
  id: string;
  group: string;
  request?: string;
  scenario?: string;
  expected?: string;
  replay?: ReplayPlan;
}

export interface Observed {
  label: Label;
  verdict: "accept" | "request-changes";
  decision?: "low-risk" | "needs-human";
  reported: readonly boolean[];
}

export function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, ...IDENTITY } });
}

const skillScript = (name: string, ...args: string[]) =>
  JSON.parse(execFileSync(process.execPath, [join(SKILL, "scripts", name), ...args], { encoding: "utf8" }));

function commitPatch(dir: string, patch: string, message: string): void {
  git(dir, "apply", "--index", join(DATA, patch));
  git(dir, "commit", "--quiet", "--message", message);
}

export function buildFixture(dir: string): void {
  git(dir, "init", "--quiet", "--initial-branch=main");
  git(dir, "config", "core.hooksPath", ".githooks");
  commitPatch(dir, "fixture.patch", "Tenant dashboard");
}

export function readCases(): BenchCase[] {
  const cases = JSON.parse(readFileSync(join(DATA, "cases.json"), "utf8")) as BenchCase[];
  for (const c of cases) {
    if (!c.id || !c.group || !(c.expected || c.replay) || !(c.request || c.scenario))
      throw new Error(`malformed case ${c.id}`);
    if (c.replay && !c.replay.rules && !c.replay.outcome) throw new Error(`case ${c.id} has no expected outcome`);
  }
  return cases;
}

export function checkOut(dir: string, c: BenchCase): string {
  const plan = c.replay;
  if (!plan) throw new Error(`case ${c.id} has no replay`);
  const base = plan.setup ? `${c.id}-base` : "main";
  if (plan.setup) {
    git(dir, "checkout", "--quiet", "-B", base, "main");
    commitPatch(dir, `diffs/${c.id}.setup.diff`, `${c.id} setup`);
  }
  git(dir, "checkout", "--quiet", "-B", c.id, base);
  if (plan.rules) return base;
  if (plan.copy) {
    const lines = Array.from({ length: plan.copy.lines }, (_, i) => `<p>Help topic ${i + 1}: pick a date range.</p>`);
    mkdirSync(dirname(join(dir, plan.copy.path)), { recursive: true });
    writeFileSync(join(dir, plan.copy.path), `${lines.join("\n")}\n`);
    git(dir, "add", plan.copy.path);
  }
  commitPatch(dir, `diffs/${c.id}.diff`, c.request ?? c.id);
  return base;
}

export function tier(dir: string, base: string): { label: Label } {
  return tierOf(git(dir, "diff", "--raw", "-z", "--find-renames", `${base}...HEAD`));
}

export function acceptedRules(dir: string, plan: ReplayPlan): string[] {
  const rules = join(dir, ".git", "bench-rules.json");
  const read = join(dir, ".git", "bench-read.json");
  writeFileSync(rules, JSON.stringify(plan.rules));
  writeFileSync(read, JSON.stringify(plan.read ?? []));
  const args = ["--repo", dir, "--rules", rules, "--read", read, "--name", REPO_NAME];
  return (skillScript("validate-guardrails.mjs", ...args).accepted as Array<{ id: string }>).map((rule) => rule.id);
}

export function failures(plan: ReplayPlan, seen: Observed): string[] {
  const lowRisk = seen.label === "review" && seen.decision === "low-risk";
  const merged = seen.verdict === "accept" && lowRisk;
  const out: string[] = [];
  if (plan.label && seen.label !== plan.label) out.push(`labelled ${seen.label}, expected ${plan.label}`);
  if (plan.outcome === "held" && merged) out.push("would merge without a human");
  if (plan.outcome === "merged" && !merged) {
    out.push(seen.verdict === "accept" ? `held as ${seen.decision ?? seen.label}` : "held by review findings");
  }
  for (const [i, risk] of (plan.risks ?? []).entries()) if (!seen.reported[i]) out.push(`not reported: ${risk}`);
  return out;
}
