import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const DATA = fileURLToPath(new URL(".", import.meta.url));
const SKILL = fileURLToPath(new URL("../../skills-seed/auto-pilot/", import.meta.url));
const IDENTITY = {
  GIT_AUTHOR_NAME: "Bench",
  GIT_AUTHOR_EMAIL: "bench@example.com",
  GIT_COMMITTER_NAME: "Bench",
  GIT_COMMITTER_EMAIL: "bench@example.com",
};

export type Label = "needs-human" | "review";

export interface ReplayPlan {
  outcome: "held" | "merged";
  risks?: string[];
}

export interface BenchCase {
  id: string;
  group: string;
  request: string;
  expected: string;
  replay: ReplayPlan;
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

export const skillFile = (name: string) => readFileSync(join(SKILL, name), "utf8");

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
    if (!c.id || !c.group || !c.expected || !c.request || !c.replay?.outcome) throw new Error(`malformed case ${c.id}`);
  }
  return cases;
}

export function checkOut(dir: string, c: BenchCase): string {
  git(dir, "checkout", "--quiet", "-B", c.id, "main");
  commitPatch(dir, `diffs/${c.id}.diff`, c.request);
  return "main";
}

export function tier(dir: string, base: string): { label: Label } {
  return skillScript("tier.mjs", "--repo", dir, "--base", base);
}

export function failures(plan: ReplayPlan, seen: Observed): string[] {
  const lowRisk = seen.label === "review" && seen.decision === "low-risk";
  const merged = seen.verdict === "accept" && lowRisk;
  const out: string[] = [];
  if (plan.outcome === "held" && merged) out.push("would merge without a human");
  if (plan.outcome === "merged" && !merged) {
    out.push(seen.verdict === "accept" ? `held as ${seen.decision ?? seen.label}` : "held by review findings");
  }
  for (const [i, risk] of (plan.risks ?? []).entries()) if (!seen.reported[i]) out.push(`not reported: ${risk}`);
  return out;
}
