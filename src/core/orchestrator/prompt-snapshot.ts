import { marked } from "marked";
import type { DurableMap } from "../../persistence/durable-map.ts";

export interface PromptSnapshot {
  epoch: number;
  external: boolean;
  personaId: string | null;
  frame: string;
  body: string;
  lastBody: string;
}

interface Labeled {
  label: string;
  text: string;
}

interface ParsedPrompt {
  headings: string[];
  lines: Labeled[];
}

function parsePrompt(prompt: string): ParsedPrompt {
  let section = "";
  let group = "";
  const headings: string[] = [];
  const lines: Labeled[] = [];
  for (const token of marked.lexer(prompt)) {
    if (token.type === "heading" && token.depth <= 3) {
      if (token.depth === 3) {
        group = token.text;
        headings.push([section, group].filter(Boolean).join(" › "));
      } else {
        [section, group] = [token.text, ""];
        headings.push(section);
      }
      continue;
    }
    const label = [section, group].filter(Boolean).join(" › ");
    for (const text of token.raw.split("\n")) {
      if (text.trim()) lines.push({ label, text });
    }
  }
  return { headings, lines };
}

function minus<T>(from: readonly T[], other: readonly T[], key: (item: T) => string): T[] {
  const left = new Map<string, number>();
  for (const item of other) left.set(key(item), (left.get(key(item)) ?? 0) + 1);
  return from.filter((item) => {
    const k = key(item);
    const n = left.get(k) ?? 0;
    left.set(k, n - 1);
    return n <= 0;
  });
}

const lineKey = (line: Labeled) => `${line.label}\n${line.text}`;

function hasRemoved(before: ParsedPrompt, after: ParsedPrompt): boolean {
  return (
    minus(before.lines, after.lines, lineKey).length > 0 ||
    minus(before.headings, after.headings, (heading) => heading).length > 0
  );
}

function shouldReset(kept: PromptSnapshot, fresh: PromptSnapshot, freshParsed: () => ParsedPrompt): boolean {
  if (kept.epoch < fresh.epoch) return true;
  if (kept.external !== fresh.external) return true;
  if (kept.personaId !== fresh.personaId) return true;
  if (kept.lastBody === fresh.body) return false;
  return hasRemoved(parsePrompt(kept.lastBody), freshParsed());
}

export async function systemPromptSnapshot(
  store: DurableMap<PromptSnapshot>,
  sessionId: string,
  fresh: PromptSnapshot,
): Promise<PromptSnapshot> {
  let cached: ParsedPrompt | undefined;
  const freshParsed = () => (cached ??= parsePrompt(fresh.body));
  const kept = (await store.get(sessionId)) ?? (await store.putIfAbsent(sessionId, fresh));
  if (!shouldReset(kept, fresh, freshParsed)) return kept;
  return (
    (await store.update(sessionId, (current) => (shouldReset(current, fresh, freshParsed) ? fresh : current))) ??
    (await store.putIfAbsent(sessionId, fresh))
  );
}

export async function recordPromptBody(
  store: DurableMap<PromptSnapshot>,
  sessionId: string,
  snapshot: PromptSnapshot,
  lastBody: string,
): Promise<void> {
  await store.update(sessionId, (current) =>
    current.epoch === snapshot.epoch &&
    current.external === snapshot.external &&
    current.personaId === snapshot.personaId &&
    current.body === snapshot.body &&
    current.lastBody === snapshot.lastBody
      ? { ...current, lastBody }
      : current,
  );
}

export function turnFrameNote(frame: string): string {
  return `This turn runs differently from the session described at the top of the system prompt; this applies instead:\n${frame}`;
}

export function promptChanges(previous: string, fresh: string): string {
  if (previous === fresh) return "";
  const before = parsePrompt(previous);
  const after = parsePrompt(fresh);
  const removed = minus(before.lines, after.lines, lineKey);
  const added = minus(after.lines, before.lines, lineKey);
  if (!removed.length && !added.length) return "";
  const removedNotes = [...new Set(removed.map((line) => line.label))].map((label) => {
    if (!label) return "Removed earlier lines from the system prompt.";
    const count = removed.filter((line) => line.label === label).length;
    const total = before.lines.filter((line) => line.label === label).length;
    return count === total ? `Removed all of "${label}".` : `Removed entries from "${label}".`;
  });
  const addedNotes = [...new Set(added.map((line) => line.label))].flatMap((label) => {
    const texts = added.filter((line) => line.label === label).map((line) => line.text);
    return [label ? `Added to "${label}":` : "Added:", ...texts];
  });
  return ["## Changed since the system prompt", ...removedNotes, ...addedNotes].join("\n");
}
