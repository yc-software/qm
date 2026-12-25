import type { chatBefore } from "./merge-chat.ts";
import { numericChoice, reportLabel, type reportScope, type Presentation } from "./merge-references.ts";
import { reportSlots } from "./merge-evidence.ts";
import { pullRef } from "./merge-gate.ts";
import { MergeDecisionError } from "./merge-intent.ts";
import type { MergeQuestionStore } from "./merge-questions.ts";

export type Exchange = Extract<Awaited<ReturnType<typeof chatBefore>>, { posts: unknown }>;
export type Receipt = Exclude<Awaited<ReturnType<MergeQuestionStore["bindings"]>>, string>[number];

export function reportPresentation(
  chat: Exchange,
  rows: readonly Receipt[],
  openings: ReadonlyMap<string, number>,
  latest: number,
  ranges: ReadonlyMap<string, unknown>,
) {
  const reports = new Map<number, string[]>();
  const members = new Map<number, Set<string>>();
  const include = (opening: number, ref: string, receipt = false) => {
    const refs = reports.get(opening) ?? [];
    const seen = members.get(opening) ?? new Set<string>();
    if (!receipt || !seen.has(ref)) refs.push(ref);
    reports.set(opening, refs);
    members.set(opening, seen.add(ref));
  };
  for (const { sourceSeq, opening } of chat.posts) for (const ref of chat.links.get(sourceSeq)!) include(opening, ref);
  for (const row of rows) include(openings.get(row.key)!, pullRef(row).toLowerCase(), true);
  const comparison = new Set([...reports.keys()].sort((a, b) => a - b));
  for (const ref of chat.literal) if (ranges.has(ref)) include(chat.replyOpening, ref, true);
  return {
    comparison,
    ordered: new Map([...reports].sort(([a], [b]) => a - b)),
    freshStatus(previousSeq: number | undefined, runId: string, receipt: (ref: string) => Receipt | undefined) {
      const last = chat.posts.at(-1);
      if (
        previousSeq === undefined ||
        !last ||
        last.turnId !== runId ||
        last.deliveredSeq <= previousSeq ||
        last.opening !== latest ||
        members.get(latest)?.size !== 1
      )
        return;
      const slots = reportSlots(last.text);
      if (slots?.length !== 1 || !slots[0] || !ranges.has(slots[0])) return;
      const status = receipt(slots[0]);
      if (status && status.at <= last.createdAt && slots[0] === pullRef(status).toLowerCase()) return slots[0];
    },
    order(
      referenced: ReadonlySet<number>,
      expanded: boolean,
      qualified: boolean,
      collectLabels: boolean,
      matches: (opening: number, turnId: string, ref: string, receipts: ReadonlyMap<string, Receipt>) => boolean,
      scope?: ReturnType<typeof reportScope>,
    ) {
      const selected = scope && [...comparison][scope.index];
      const focused = (opening: number) =>
        selected !== undefined
          ? opening === selected
          : opening >= latest || (expanded ? comparison : referenced).has(opening);
      if (qualified && chat.truncated)
        throw new MergeDecisionError("cannot verify presentation: incomplete delivery history");
      const ambiguous = new Set(rows.filter((row) => row.ambiguous).map((row) => openings.get(row.key)!));
      if (!qualified && [...ambiguous].some(focused))
        throw new MergeDecisionError("cannot verify presentation: conflicting receipt");
      const receipts = new Map(rows.map((row) => [row.key, row]));
      const shown = new Map<number, (description?: string) => Presentation[number]>();
      for (const post of chat.posts) {
        const { opening, sourceSeq, turnId } = post;
        if (selected !== undefined && opening < selected && !scope?.latest && !comparison.has(opening)) {
          if (numericChoice(chat.focusedText(post)).mentions.some((m) => !m.bare))
            throw new MergeDecisionError("cannot verify presentation: missing report reference");
        }
        if ((selected !== undefined || !qualified) && !focused(opening)) continue;
        if (ambiguous.has(opening)) {
          shown.set(opening, () => []);
          continue;
        }
        const report = presentedReport(
          chat.focusedText(post),
          collectLabels,
          (ref) => !!turnId && matches(opening, turnId, ref, receipts),
        );
        if (!report) throw new MergeDecisionError("cannot verify presentation: ambiguous report slots");
        if (!report.length) continue;
        const links = chat.links.get(sourceSeq)!;
        if (!turnId || !links.length)
          throw new MergeDecisionError("cannot verify presentation: missing report reference");
        if (shown.has(opening) || links.length !== reports.get(opening)?.length)
          throw new MergeDecisionError("cannot verify presentation: link inventory mismatch");
        shown.set(opening, report.select);
      }
      if ([...comparison].some((opening) => focused(opening) && !shown.has(opening)))
        throw new MergeDecisionError("cannot verify presentation: registered report missing");
      if (selected !== undefined)
        return (description?: string): Presentation =>
          Array.from(comparison, (opening) => shown.get(opening)?.(description) ?? []);
      if (expanded && !qualified) shown.delete(latest);
      return (description?: string): Presentation => [...shown.values()].map((select) => select(description));
    },
  };
}

function presentedReport(text: string, collectLabels: boolean, verified: (ref: string) => boolean) {
  const labels: [number | undefined, string][] = [];
  const slots = reportSlots(
    text,
    collectLabels ? (index, label) => labels.push([index, reportLabel(label)]) : undefined,
  );
  if (!slots) return;
  const seen = new Set<string>();
  const eligible = slots.map((ref, index) => {
    if (!ref || seen.has(ref)) return undefined;
    seen.add(ref);
    if (slots[index + 1] !== ref && verified(ref)) return ref;
    return undefined;
  });
  return {
    length: slots.length,
    select(description?: string) {
      if (!description) return eligible;
      const mentioned = new Set<number | undefined>();
      const exact = new Set<number>();
      for (const [index, normalized] of labels) {
        if (` ${normalized} `.includes(` ${description} `)) mentioned.add(index);
        if (index !== undefined && normalized === description) exact.add(index);
      }
      return eligible.map((ref, index) => (mentioned.size === 1 && exact.has(index) ? ref : undefined));
    },
  };
}
