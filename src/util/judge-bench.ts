import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { outermostJsonObject } from "./text.ts";

export type Scores<A extends string> = Record<A, number>;

export interface BenchVerdict<A extends string> {
  scores: Scores<A>;
  notes: string;
}

export interface ScoreRow<A extends string> {
  group: string;
  cases: number;
  scores: Scores<A>;
  overall: number;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

export function readFixtures<T>(dir: string, parse: (raw: unknown, source: string) => T): T[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => parse(JSON.parse(readFileSync(join(dir, f), "utf8")), f));
}

export function parseBenchScores<A extends string>(out: string, axes: readonly A[]): BenchVerdict<A> {
  const object = outermostJsonObject(out);
  if (!object) throw new Error(`judge output had no JSON object: ${out.slice(0, 200)}`);
  const o = JSON.parse(object) as Record<string, unknown>;
  const score = (axis: A): number => {
    const v = o[axis];
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`judge gave no numeric ${axis}: ${object}`);
    return Math.min(10, Math.max(0, Math.round(v)));
  };
  return {
    scores: Object.fromEntries(axes.map((axis) => [axis, score(axis)])) as Scores<A>,
    notes: typeof o.notes === "string" ? o.notes : "",
  };
}

export async function judge<A extends string>(
  ask: (systemPrompt: string, prompt: string) => Promise<string | undefined>,
  systemPrompt: string,
  input: string,
  axes: readonly A[],
): Promise<BenchVerdict<A>> {
  const out = await ask(systemPrompt, input);
  if (out === undefined) throw new Error("no judge model is configured");
  return parseBenchScores(out, axes);
}

export function verdictLine<A extends string>(label: string, verdict: BenchVerdict<A>): string {
  const scores = Object.entries(verdict.scores).map(([axis, score]) => `${axis}=${score}`);
  return `${label}: ${scores.join(" ")} — ${verdict.notes}`;
}

export function summarizeVerdicts<A extends string>(
  results: ReadonlyArray<{ group: string; verdict: BenchVerdict<A> }>,
  axes: readonly A[],
): ScoreRow<A>[] {
  const byGroup = new Map<string, BenchVerdict<A>[]>();
  for (const r of results) byGroup.set(r.group, [...(byGroup.get(r.group) ?? []), r.verdict]);
  const rows = [...byGroup].map(([group, verdicts]) => {
    const scores = Object.fromEntries(
      axes.map((axis) => [axis, round1(verdicts.reduce((s, v) => s + v.scores[axis], 0) / verdicts.length)]),
    ) as Scores<A>;
    const overall = round1(axes.reduce((s, axis) => s + scores[axis], 0) / axes.length);
    return { group, cases: verdicts.length, scores, overall };
  });
  return rows.sort((a, b) => b.overall - a.overall);
}

export function formatScoreTable<A extends string>(
  rows: ScoreRow<A>[],
  axes: readonly A[],
  groupLabel: string,
): string {
  const header = [groupLabel, "cases", ...axes, "overall"];
  const data = rows.map((r) => [
    r.group,
    String(r.cases),
    ...axes.map((axis) => r.scores[axis].toFixed(1)),
    r.overall.toFixed(1),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...data.map((row) => row[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ");
  return [line(header), line(widths.map((w) => "-".repeat(w))), ...data.map(line)].join("\n");
}

export function floorFailures<A extends string>(scores: Scores<A>, floors: Scores<A>): string[] {
  return (Object.keys(floors) as A[])
    .filter((axis) => scores[axis] < floors[axis])
    .map((axis) => `${axis} ${scores[axis]} < floor ${floors[axis]}`);
}
