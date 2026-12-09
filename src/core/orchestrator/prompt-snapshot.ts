import { Lexer, Tokenizer } from "marked";
import type { DurableMap } from "../../persistence/durable-map.ts";

class FlatTokenizer extends Tokenizer {
  override blockquote(): undefined {
    return undefined;
  }
  override list(): undefined {
    return undefined;
  }
  override lheading(): undefined {
    return undefined;
  }
  override html(): undefined {
    return undefined;
  }
}

export interface PromptSnapshot {
  epoch: number;
  external: boolean;
  personaId: string | null;
  frame: string;
  body: string;
  lastBody?: string;
}

export interface LabeledLine {
  label: string;
  text: string;
}

interface ParsedPrompt {
  headings: string[];
  lines: LabeledLine[];
}

export function snapshotLastBody(snapshot: Pick<PromptSnapshot, "body" | "lastBody">): string {
  return snapshot.lastBody ?? snapshot.body;
}

function promptSectionLabel(section: string, group?: string): string {
  return [section, group].filter(Boolean).join(" › ");
}

function parsePrompt(prompt: string): ParsedPrompt {
  let section = "";
  let group = "";
  const headings: string[] = [];
  const lines: LabeledLine[] = [];
  for (const token of new Lexer({ tokenizer: new FlatTokenizer() }).blockTokens(prompt.replaceAll("\r\n", "\n"), [])) {
    if (token.type === "heading" && token.depth <= 3) {
      if (token.depth === 3) {
        group = token.text;
        headings.push(promptSectionLabel(section, group));
      } else {
        [section, group] = [token.text, ""];
        headings.push(section);
      }
      continue;
    }
    const label = promptSectionLabel(section, group);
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

const lineKey = (line: LabeledLine) => `${line.label}\n${line.text}`;

function hasRemoved(before: ParsedPrompt, after: ParsedPrompt): boolean {
  return (
    minus(before.lines, after.lines, lineKey).length > 0 ||
    minus(before.headings, after.headings, (heading) => heading).length > 0
  );
}

function diffPrompt(before: ParsedPrompt, after: ParsedPrompt): { changes: string; added: LabeledLine[] } {
  const removed = minus(before.lines, after.lines, lineKey);
  const added = minus(after.lines, before.lines, lineKey);
  if (!removed.length && !added.length) return { changes: "", added: [] };
  const removedLabel = (label: string) => (label.startsWith("Credentials › ") ? "Credentials" : label);
  const removedNotes = [...new Set(removed.map((line) => removedLabel(line.label)))].map((label) => {
    if (!label) return "Removed earlier lines from the system prompt.";
    const count = removed.filter((line) => removedLabel(line.label) === label).length;
    const total = before.lines.filter((line) => removedLabel(line.label) === label).length;
    return count === total ? `Removed all of "${label}".` : `Removed entries from "${label}".`;
  });
  const addedNotes = [...new Set(added.map((line) => line.label))].flatMap((label) => {
    const texts = added.filter((line) => line.label === label).map((line) => line.text);
    return [label ? `Added to "${label}":` : "Added:", ...texts];
  });
  return { changes: ["## Changed since the system prompt", ...removedNotes, ...addedNotes].join("\n"), added };
}

function shouldReset(
  kept: PromptSnapshot,
  fresh: PromptSnapshot,
  evicted: boolean,
  parse: (body: string) => ParsedPrompt,
): boolean {
  if (kept.epoch < fresh.epoch) return true;
  if (kept.external !== fresh.external) return true;
  if (kept.personaId !== fresh.personaId) return true;
  if (evicted && (kept.lastBody !== undefined || kept.body !== fresh.body)) return true;
  const previousBody = snapshotLastBody(kept);
  if (previousBody === fresh.body) return false;
  return hasRemoved(parse(previousBody), parse(fresh.body));
}

function resetValue(current: PromptSnapshot, fresh: PromptSnapshot, keepFrame: boolean): PromptSnapshot {
  const epoch = Math.max(current.epoch, fresh.epoch);
  const frame = keepFrame && current.external === fresh.external ? current.frame : fresh.frame;
  return {
    epoch,
    external: fresh.external,
    personaId: fresh.personaId,
    frame,
    body: fresh.body,
  };
}

export async function systemPromptSnapshot(
  store: DurableMap<PromptSnapshot>,
  sessionId: string,
  fresh: PromptSnapshot,
  opts?: { keepFrame?: boolean; evicted?: boolean },
): Promise<{ snapshot: PromptSnapshot; changes: string; added: LabeledLine[] }> {
  const parsed = new Map<string, ParsedPrompt>();
  const parse = (body: string) => {
    let hit = parsed.get(body);
    if (!hit) {
      hit = parsePrompt(body);
      parsed.set(body, hit);
    }
    return hit;
  };
  const initial: PromptSnapshot = {
    epoch: fresh.epoch,
    external: fresh.external,
    personaId: fresh.personaId,
    frame: fresh.frame,
    body: fresh.body,
  };
  const keepFrame = opts?.keepFrame === true;
  const evicted = opts?.evicted === true;
  let snapshot = (await store.get(sessionId)) ?? (await store.putIfAbsent(sessionId, initial));
  if (shouldReset(snapshot, initial, evicted, parse)) {
    snapshot =
      (await store.update(sessionId, (current) =>
        shouldReset(current, initial, evicted, parse) ? resetValue(current, initial, keepFrame) : current,
      )) ?? (await store.putIfAbsent(sessionId, initial));
  }
  const previousBody = snapshotLastBody(snapshot);
  const { changes, added } =
    previousBody === initial.body ? { changes: "", added: [] } : diffPrompt(parse(previousBody), parse(initial.body));
  return { snapshot, changes, added };
}

export async function recordPromptBody(
  store: DurableMap<PromptSnapshot>,
  sessionId: string,
  snapshot: PromptSnapshot,
  lastBody: string,
): Promise<void> {
  const expectedLastBody = snapshotLastBody(snapshot);
  await store.update(sessionId, (current) => {
    if (
      current.epoch !== snapshot.epoch ||
      current.external !== snapshot.external ||
      current.personaId !== snapshot.personaId ||
      current.body !== snapshot.body ||
      snapshotLastBody(current) !== expectedLastBody
    )
      return current;
    if (lastBody === current.body) {
      return {
        epoch: current.epoch,
        external: current.external,
        personaId: current.personaId,
        frame: current.frame,
        body: current.body,
      };
    }
    return { ...current, lastBody };
  });
}

export function turnFrameNote(frame: string): string {
  return `This turn runs differently from the session described at the top of the system prompt; this applies instead:\n${frame}`;
}

export function promptChanges(previous: string, fresh: string): string {
  if (previous === fresh) return "";
  return diffPrompt(parsePrompt(previous), parsePrompt(fresh)).changes;
}
