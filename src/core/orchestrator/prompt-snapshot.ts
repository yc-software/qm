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

function fenceMarker(line: string): { char: "`" | "~"; len: number; rest: string } | null {
  const trimmed = line.trimStart();
  if (line.length - trimmed.length > 3) return null;
  const char = trimmed[0];
  if (char !== "`" && char !== "~") return null;
  let len = 0;
  while (trimmed[len] === char) len++;
  if (len < 3) return null;
  return { char, len, rest: trimmed.slice(len) };
}

function parsePrompt(prompt: string): ParsedPrompt {
  let section = "";
  let group = "";
  let fence: { char: "`" | "~"; len: number } | null = null;
  const headings: string[] = [];
  const lines: Labeled[] = [];
  for (const text of prompt.split("\n")) {
    if (!text.trim()) continue;
    const marker = fenceMarker(text);
    if (fence) {
      if (marker && marker.char === fence.char && marker.len >= fence.len && !marker.rest.trim()) fence = null;
      lines.push({ label: [section, group].filter(Boolean).join(" › "), text });
      continue;
    }
    if (marker && (marker.char === "~" || !marker.rest.includes("`"))) {
      fence = { char: marker.char, len: marker.len };
      lines.push({ label: [section, group].filter(Boolean).join(" › "), text });
      continue;
    }
    if (text.startsWith("### ")) {
      group = text.slice(4);
      headings.push([section, group].filter(Boolean).join(" › "));
    } else if (text.startsWith("## ") || text.startsWith("# ")) {
      [section, group] = [text.slice(text.indexOf(" ") + 1), ""];
      headings.push(section);
    } else {
      lines.push({ label: [section, group].filter(Boolean).join(" › "), text });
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
  if (kept.body !== fresh.body && hasRemoved(parsePrompt(kept.body), freshParsed())) return true;
  if (kept.lastBody !== kept.body && hasRemoved(parsePrompt(kept.lastBody), freshParsed())) return true;
  return false;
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
