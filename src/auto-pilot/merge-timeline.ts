import { MAX_LLM_REQUEST_BYTES } from "../core/attachments.ts";
import type { Item } from "../sessions/items.ts";
import type { visibleMessages } from "../sessions/session-share.ts";
import { countTokensUntilOverBudget } from "../util/tokens.ts";
import { directiveReference } from "./merge-choices.ts";
import { MergeDecisionError } from "./merge-intent.ts";
import { words } from "./merge-references.ts";

export const tooLong = { why: "the selected evidence exceeds the policy model's history budget" } as const;

type Line = ReturnType<typeof visibleMessages>[number] & { opening: number };
type Update = { seq: number; text: Item["text"]; position: string };
type Earlier = { text: string; repeats: number };

export function recentMessageBudget(reply: string, budget: number) {
  let remaining = budget;
  return {
    get overflow() {
      return remaining < 0;
    },
    fits(text: string) {
      remaining -= countTokensUntilOverBudget(text, remaining);
      return remaining >= 0 || !!directiveReference(reply);
    },
  };
}

function columns(text: string) {
  const parts: (string | number)[] = [];
  let start = 0;
  for (const { segment, index, isWordLike } of words.segment(text)) {
    const n = Number(segment);
    if (!isWordLike || !Number.isSafeInteger(n) || String(n) !== segment) continue;
    parts.push(text.slice(start, index), n);
    start = index + segment.length;
  }
  if (parts.length) return [...parts, text.slice(start)];
  const split = text.lastIndexOf(" ") + 1;
  return [text.slice(0, split), text.slice(split), ""];
}

function* compactEarlier(prior: Earlier[]) {
  for (let end = 0; end < prior.length;) {
    const first = prior[end++]!;
    if (first.repeats > 1 || prior[end]?.repeats !== 1) {
      yield first.repeats > 1 ? first : first.text;
      continue;
    }
    const pattern = columns(first.text);
    const rows = [pattern];
    let length = first.text.length;
    while (prior[end]?.repeats === 1) {
      const text = prior[end]!.text;
      const row = columns(text);
      if (
        row.length !== pattern.length ||
        pattern.some((value, i) => (i % 2 ? typeof row[i] !== typeof value : row[i] !== value))
      )
        break;
      rows.push(row);
      length += text.length;
      end++;
    }
    if (rows.length === 1) {
      yield first.text;
      continue;
    }
    const entry = {
      words: pattern.map((value, i) => {
        if (i % 2 === 0) return String(value);
        const values = rows.map((row) => row[i]!);
        if (values.every((v) => v === value)) return String(value);
        if (typeof value === "number" && values.every((v, j) => v === value + j))
          return { first: value, last: value + values.length - 1 };
        return values;
      }),
    };
    if (JSON.stringify(entry).length < length) yield entry;
    else for (let i = end - rows.length; i < end; i++) yield prior[i]!.text;
  }
}

export function instructionTimeline(
  dialogue: Line[],
  {
    prior,
    firstReply,
    updates,
    restrictions,
    budget,
  }: {
    prior: readonly Item[];
    firstReply: number;
    updates: readonly Update[];
    restrictions: readonly { text: string }[];
    budget: number;
  },
) {
  const original = (m: Line) => m.role === "user" && m.sourceSeq >= firstReply;
  const continuous =
    !prior.length ||
    (dialogue.length >= prior.length &&
      dialogue.slice(-prior.length).every((m, i) => m.role === "user" && m.sourceSeq === prior[i]!.seq));
  if (!continuous) {
    const visible = new Set(dialogue.filter(original).map((m) => m.sourceSeq));
    if (visible.size !== prior.length || prior.some((item) => !visible.has(item.seq)))
      return { why: "cannot verify the earlier instructions" } as const;
  }
  const groups: { instruction: number; through?: number }[] = [];
  const inputs = new Map<number, { instruction: number; text: string; through?: number }>();
  if (prior.length) {
    const replies = continuous ? dialogue.splice(-prior.length) : [];
    let next = 0;
    for (let i = 0; i < prior.length;) {
      const first = replies[i];
      let end = i + 1;
      if (first) {
        while (updates[next] && updates[next]!.seq < first.sourceSeq) next++;
        const boundary = updates[next]?.seq ?? Infinity;
        while (end < replies.length && replies[end]!.text === first.text && replies[end]!.sourceSeq < boundary) end++;
        dialogue.push(end - i === 1 ? first : { ...first, text: `[repeated ${end - i} times] ${first.text}` });
      }
      const group = { instruction: i + 1, ...(end > i + 1 && { through: end }) };
      groups.push(group);
      inputs.set(prior[i]!.seq, { ...group, text: prior[i]!.text! });
      i = end;
    }
  }

  function render(
    messages: readonly Line[],
    texts: ReadonlyMap<number, string>,
    sources: readonly { text: string; at: number }[],
    selected: (opening: number) => boolean,
    policy: boolean,
  ) {
    const lines: string[] = [];
    let rendered = 0;
    const charge = (text: string) => {
      rendered += Buffer.byteLength(text);
      if (rendered > MAX_LLM_REQUEST_BYTES) throw new MergeDecisionError(tooLong.why);
    };
    const omitted: Earlier[] = [];
    const remember = (text: string) => {
      const last = omitted.at(-1);
      if (last?.text === text) last.repeats++;
      else omitted.push({ text, repeats: 1 });
    };
    const flush = () => {
      if (!omitted.length) return;
      const earlier = [];
      const formats = new Set<string>();
      for (const entry of compactEarlier(omitted)) {
        const encoded = JSON.stringify(entry);
        charge(encoded);
        earlier.push(encoded);
        if (typeof entry === "string") continue;
        if ("words" in entry) formats.add("concatenate words at matching array or inclusive range positions");
        else formats.add("repeat text as counted");
      }
      lines.push(`Earlier from Person (${["reports omitted", ...formats].join("; ")}): [${earlier.join(",")}]`);
      omitted.length = 0;
    };
    if (policy) for (const { text } of restrictions) remember(text);
    let next = 0;
    const includeUpdates = (before: number) => {
      while (policy && next < updates.length && updates[next]!.seq < before) {
        flush();
        const start = next;
        const { position } = updates[next++]!;
        while (updates[next]?.position === position && updates[next]!.seq < before) next++;
        const group = [];
        for (let i = start; i < next;) {
          const { text } = updates[i]!;
          let end = i + 1;
          while (end < next && updates[end]!.text === text) end++;
          group.push(end === i + 1 ? text : { text, repeats: end - i });
          i = end;
        }
        const line = `Non-personal restrictions only, ${position}: ${JSON.stringify(group)}`;
        charge(line);
        lines.push(line);
      }
    };
    for (const m of messages) {
      includeUpdates(m.deliveredSeq);
      if (!original(m) && !selected(m.opening)) remember(m.text);
      else {
        flush();
        const text = texts.get(m.sourceSeq) ?? m.text;
        charge(text);
        const input = inputs.get(m.sourceSeq);
        if (input && m.role === "user") {
          const source = sources[input.instruction - 1];
          if (!source || source.text !== input.text || !Number.isSafeInteger(source.at))
            throw new MergeDecisionError("unverified prior input metadata");
          const { instruction, text, through } = input;
          const row = through === undefined ? [instruction, text] : [instruction, text, through];
          lines.push(`Earlier personal input: ${JSON.stringify(row)}`);
        } else lines.push(`${m.role === "assistant" ? "QM" : "Person"}: ${text}`);
      }
    }
    includeUpdates(Infinity);
    flush();
    const text = lines.join("\n\n");
    if (Buffer.byteLength(text) > MAX_LLM_REQUEST_BYTES || countTokensUntilOverBudget(text, budget) > budget)
      throw new MergeDecisionError(tooLong.why);
    return text;
  }
  return { why: undefined, dialogue, continuous, groups, original, render };
}
