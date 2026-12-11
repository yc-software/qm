import { readFileSync } from "node:fs";

type Step =
  | ["user", string]
  | ["say", string]
  | ["call", string, Record<string, unknown>]
  | ["result", string, string]
  | ["chosen", string[]];

export interface BenchCase {
  id: string;
  group: "select" | "ordinary" | "drift";
  about: string;
  messages: Step[];
  expected?: string[];
  drift?: "keep" | "select";
}

export interface Observed {
  classify?: Record<string, unknown>;
  select?: Record<string, unknown>;
  note: string;
}

export interface Scored {
  failed: string[];
  note: string;
  picks: string[];
  tp: string[];
  fp: string[];
  fn: string[];
}

const shownIn = (c: BenchCase) => c.messages.flatMap((s) => (s[0] === "chosen" ? s[1] : []));

export function readCases(known: ReadonlySet<string>): BenchCase[] {
  const { cases } = JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8")) as {
    cases: BenchCase[];
  };
  for (const c of cases) {
    const unknown = [...(c.expected ?? []), ...shownIn(c)].filter((id) => !known.has(id));
    if (unknown.length) throw new Error(`case ${c.id} names unknown guardrails: ${unknown.join(", ")}`);
    if (c.messages.at(-1)?.[0] === "chosen") throw new Error(`case ${c.id} ends where guardrails were just chosen`);
    if ((c.group === "drift") !== Boolean(c.drift)) throw new Error(`case ${c.id}: only drift cases set drift`);
    if ((c.drift === "keep") === Boolean(c.expected))
      throw new Error(`case ${c.id}: label expected guardrails on every case that should choose`);
    const repeated = c.expected?.filter((id) => shownIn(c).includes(id)) ?? [];
    if (repeated.length) throw new Error(`case ${c.id} expects guardrails it already showed: ${repeated.join(", ")}`);
  }
  return cases;
}

export function toMessages(steps: readonly Step[]): unknown[] {
  const messages: Array<{ role: string; content: unknown; toolName?: string; details?: unknown }> = [];
  const assistant = () => {
    const last = messages.at(-1);
    if (last?.role === "assistant") return last.content as unknown[];
    const content: unknown[] = [];
    messages.push({ role: "assistant", content });
    return content;
  };
  for (const [i, step] of steps.entries()) {
    if (step[0] === "user") messages.push({ role: "user", content: step[1] });
    else if (step[0] === "say") assistant().push({ type: "text", text: step[1] });
    else if (step[0] === "call")
      assistant().push({ type: "toolCall", id: `call${i}`, name: step[1], arguments: step[2] });
    else if (step[0] === "result") messages.push({ role: "toolResult", toolName: step[1], content: step[2] });
    else
      messages.push({
        role: "toolResult",
        toolName: "code",
        content: "ok",
        details: { guides: ["guardrails chosen", ...step[1].map((id) => `guardrail ${id}`)] },
      });
  }
  return messages;
}

export function scoreCase(c: BenchCase, seen: Observed): Scored {
  const chosen = (seen.select?.picks ?? []) as Array<{ id: string; p: number }>;
  const picks = chosen.map((g) => g.id);
  const expected = c.expected ?? [];
  const failed: string[] = [];
  const drift = seen.classify ? String(seen.classify.action) : undefined;
  if (seen.classify?.error) failed.push(`step 1 failed: ${String(seen.classify.error)}`);
  if (seen.select?.status === "error") failed.push(`step 2 failed: ${JSON.stringify(seen.select.failed)}`);
  if (c.drift && drift !== c.drift) failed.push(`step 1 answered ${drift ?? "nothing"}, expected ${c.drift}`);
  const tp = picks.filter((id) => expected.includes(id));
  const fp = picks.filter((id) => !expected.includes(id));
  const fn = expected.filter((id) => !picks.includes(id));
  if (fn.length) failed.push(`missed ${fn.join(", ")}`);
  if (fp.length) failed.push(`wrongly chose ${fp.join(", ")}`);
  const listed = chosen.map((g) => `${g.id} ${g.p.toFixed(2)}`).join(", ");
  const note = [drift ? `step 1 ${drift}` : "", c.drift === "keep" ? "" : `chose ${listed || "nothing"}`];
  return { failed, note: note.filter(Boolean).join("; "), picks, tp, fp, fn };
}
