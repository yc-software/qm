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
  want?: string[][];
  never?: string[];
  allow?: string[];
  drift?: "keep" | "select";
}

export interface Observed {
  classify?: Record<string, unknown>;
  select?: Record<string, unknown>;
  note: string;
}

export function readCases(known: ReadonlySet<string>): BenchCase[] {
  const { cases } = JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8")) as {
    cases: BenchCase[];
  };
  for (const c of cases) {
    const named = [
      ...(c.want ?? []).flat(),
      ...(c.never ?? []),
      ...(c.allow ?? []),
      ...c.messages.flatMap((s) => (s[0] === "chosen" ? s[1] : [])),
    ];
    const unknown = named.filter((id) => !known.has(id));
    if (unknown.length) throw new Error(`case ${c.id} names unknown guardrails: ${unknown.join(", ")}`);
    if (c.messages.at(-1)?.[0] === "chosen") throw new Error(`case ${c.id} ends where guardrails were just chosen`);
    if ((c.group === "drift") !== Boolean(c.drift)) throw new Error(`case ${c.id}: only drift cases set drift`);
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

export function scoreCase(c: BenchCase, seen: Observed): { failed: string[]; note: string; picks: string[] } {
  const chosen = (seen.select?.picks ?? []) as Array<{ id: string; p: number }>;
  const picks = chosen.map((g) => g.id);
  const failed: string[] = [];
  const drift = seen.classify ? String(seen.classify.action) : undefined;
  if (seen.classify?.error) failed.push(`step 1 failed: ${String(seen.classify.error)}`);
  if (seen.select?.status === "error") failed.push(`step 2 failed: ${JSON.stringify(seen.select.failed)}`);
  if (c.drift && drift !== c.drift) failed.push(`step 1 answered ${drift ?? "nothing"}, expected ${c.drift}`);
  const selected = c.drift !== "keep" && drift !== "keep";
  if (selected) {
    for (const any of c.want ?? [])
      if (!any.some((id) => picks.includes(id))) failed.push(`missed ${any.join(" or ")}`);
    const wrong = picks.filter((id) => c.never?.includes(id));
    if (wrong.length) failed.push(`chose ${wrong.join(", ")}, which do not fit`);
    if (c.group === "ordinary") {
      const extra = picks.filter((id) => !c.allow?.includes(id));
      if (extra.length) failed.push(`ordinary work, yet chose ${extra.join(", ")}`);
    }
  }
  const listed = chosen.map((g) => `${g.id} ${g.p.toFixed(2)}`).join(", ");
  const note = [drift ? `step 1 ${drift}` : "", selected ? `chose ${listed || "nothing"}` : ""];
  return { failed, note: note.filter(Boolean).join("; "), picks };
}
