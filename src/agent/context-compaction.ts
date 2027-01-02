import type { RunStop } from "../runs/run-store.ts";
import { contextSummary } from "../sessions/session-store.ts";
import {
  isNarration,
  isOverheard,
  isUserItem,
  itemFields,
  type Item,
  proseText,
  stepMessage,
} from "../sessions/items.ts";
import { tailSlice } from "../util/text.ts";
import { headSlice } from "../../plugins/chassis/src/text.ts";
import { countTokens } from "../util/tokens.ts";
import { replayableDocumentMetas } from "../core/documents.ts";

const MAX_COMPACT_ENTRY_CHARS = 16_000;
const COMPACT_ENTRY_TAIL_CHARS = 2_000;
const CHAINED_SUMMARY_PREFIX_HEADROOM = 1_000;
const FALLBACK_SUMMARY_BODY_CHARS = 8_000;
const FALLBACK_SUMMARY_TAIL_CHARS = 6_000;

function headTailSlice(s: string, maxChars: number, tailChars: number): string {
  if (s.length <= maxChars) return s;
  const notice = `…[truncated — ${s.length} chars]…`;
  return headSlice(s, maxChars - tailChars - notice.length) + notice + tailSlice(s, tailChars);
}

const UNRECORDED_OUTCOME = "its outcome wasn't recorded. Check what happened before retrying.";

export const INTERRUPTED_TOOL_RESULT = `[system] This call was interrupted; ${UNRECORDED_OUTCOME}`;

export function stoppedToolResult(reason: string): string {
  return `[system] Turn stopped ${reason} while this call was running; ${UNRECORDED_OUTCOME}`;
}

const STOP_CAUSES = {
  parked: "A pause to let a person's turn run first",
  shutdown: "A routine platform deploy",
  lease_expired: "A worker crash",
  error: "An internal error",
  provider: "A model-provider failure",
};

export function unrecordedToolResult(stop: RunStop | undefined): string {
  const by =
    stop?.kind === "error" && stop.code
      ? `${STOP_CAUSES.provider} (${stop.code}${stop.status !== undefined ? `, HTTP ${stop.status}` : ""})`
      : stop && STOP_CAUSES[stop.kind];
  return by ? `[system] ${by} interrupted this call; ${UNRECORDED_OUTCOME}` : INTERRUPTED_TOOL_RESULT;
}

export function contextSummaryHeader(throughSeq: number, writtenAt: number): string {
  const stamp = entryStamp(writtenAt);
  return `[Earlier conversation summary, covering entries through seq ${throughSeq}${stamp ? ` (written${stamp})` : ""}: an index of turns compacted out of your context. Entries after it appear verbatim and are newer; where they disagree, such as a task listed here as open but answered later, the later entries win. Conversation turns and tool calls can be reopened with the history tool (seq parameter; a very long entry returns as head and tail), or searched (query). Tool results are excluded.]`;
}

function stepId(item: Item): string | null {
  const id = stepMessage(item)?.id;
  return typeof id === "string" ? id : null;
}

function modelReplayable(items: Item[]): Item[] {
  const retractedSteps = new Set(items.flatMap((e) => (e.body.retracted && stepId(e) ? [stepId(e)] : [])));
  return items.filter(
    (e) =>
      ((e.kind !== "Reasoning" && !isNarration(e)) || stepMessage(e) !== null) &&
      !retractedSteps.has(stepId(e)) &&
      e.body.slackReplyReceipt !== true &&
      e.kind !== "Error",
  );
}

export function forModelContext(items: Item[]): Item[] {
  const replayable = modelReplayable(items);
  const latest = replayable.findLast((e) => contextSummary(e));
  if (!latest) return replayable;
  const throughSeq = contextSummary(latest)!.throughSeq;
  return [
    latest,
    ...replayable.filter(
      (e) => !contextSummary(e) && e.seq > throughSeq && (e.kind !== "Reasoning" || e.seq > latest.seq),
    ),
  ];
}

export function forSearchView(items: Item[]): Item[] {
  const replayable = modelReplayable(items);
  const latest = replayable.findLast((e) => contextSummary(e));
  return replayable.filter(
    (e) => e.kind !== "ToolResult" && e.kind !== "Reasoning" && !isNarration(e) && (!contextSummary(e) || e === latest),
  );
}

const itemTokenCache = new Map<string, number>();
const ITEM_TOKEN_CACHE_MAX = 50_000;

export function estimateItemTokens(item: Item): number {
  const prose = item.kind === "Reasoning" ? (item.text ?? "") : proseText(item);
  const environment = item.kind === "Reasoning" ? null : item.body.environment;
  const text =
    prose !== null
      ? [prose, environment].filter((s) => typeof s === "string" && s).join("\n\n")
      : JSON.stringify(itemFields(item));
  const key = `${item.sessionId}:${item.seq}:${text.length}`;
  const hit = itemTokenCache.get(key);
  if (hit !== undefined) return hit;
  const n = countTokens(text);
  if (itemTokenCache.size >= ITEM_TOKEN_CACHE_MAX) {
    itemTokenCache.delete(itemTokenCache.keys().next().value!);
  }
  itemTokenCache.set(key, n);
  return n;
}

export function estimateHistoryTokens(history: Item[]): number {
  let total = 0;
  for (const item of history) total += estimateItemTokens(item);
  return total;
}

function alignedKeptStart(history: Item[], start: number): number {
  const calls = new Map<string, number>();
  for (let i = 0; i < start; i++) {
    const item = history[i]!;
    if (item.kind === "ToolCall" && item.callId) calls.set(item.callId, i);
  }
  let aligned = start;
  for (let i = history.length - 1; i >= aligned; i--) {
    const item = history[i]!;
    if (item.kind !== "ToolResult" || !item.callId) continue;
    const call = calls.get(item.callId);
    if (call !== undefined && call < aligned) aligned = call;
  }
  return aligned;
}

export function recentItemCountWithinBudget(history: Item[], maxTokens: number): number {
  let count = 0;
  let tokens = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const next = tokens + estimateItemTokens(history[i]!);
    if (count >= 1 && next > maxTokens) break;
    tokens = next;
    count += 1;
  }
  return history.length - alignedKeptStart(history, history.length - count);
}

function entryStamp(createdAt: number): string {
  return Number.isFinite(createdAt) && createdAt > 0 ? ` ${new Date(createdAt).toISOString().slice(0, 16)}Z` : "";
}

export function compactTranscript(history: Item[]): string {
  const recorded = new Set<string>();
  for (const item of history)
    if (item.kind === "ToolResult" && item.callId && item.body.interrupted !== true) recorded.add(item.callId);
  const lines: string[] = [];
  const push = (line: string) => lines.push(headTailSlice(line, MAX_COMPACT_ENTRY_CHARS, COMPACT_ENTRY_TAIL_CHARS));
  for (const item of history) {
    if (item.kind === "Reasoning") continue;
    const stamp = entryStamp(item.createdAt);
    const summary = contextSummary(item);
    if (summary) {
      push(`Prior summary through seq ${summary.throughSeq}${stamp ? ` (written${stamp})` : ""}: ${summary.text}`);
      continue;
    }
    const ov = isOverheard(item);
    const text = (proseText(item) ?? "").trim();
    const ovFiles = ov && Array.isArray(item.body.files) ? item.body.files.map(String).filter(Boolean) : [];
    const files =
      isUserItem(item) && !ov
        ? replayableDocumentMetas(item.body).map((meta) => `${meta.name} [file ${meta.artifactId}]`)
        : ovFiles;
    const name = item.body.name;
    const author = isUserItem(item) && typeof name === "string" && name ? name : null;
    const label = ov
      ? `overheard#${item.seq}${stamp} (${item.body.sourceRole === "agent" ? "agent" : (author ?? "someone")})`
      : `${item.kind}#${item.seq}${stamp}${author ? ` (${author})` : ""}`;
    if (text) push(`${label}: ${text}${files.length ? ` (files: ${files.join(", ")})` : ""}`);
    else if (ov && ovFiles.length) push(`${label}: (shared file) (files: ${ovFiles.join(", ")})`);
    else if (!ov) {
      const fields = {
        ...itemFields(item),
        memoryRecall: undefined,
        memoryRecallOutcomes: undefined,
        screenedLabels: undefined,
        environmentLabels: undefined,
        rosterSnapshot: undefined,
      };
      push(`${label}:${item.isError === true ? " [isError]" : ""} ${JSON.stringify(fields)}`);
    }
    if (item.kind === "ToolCall" && item.callId && !recorded.has(item.callId))
      lines.push(`ToolResult for ToolCall#${item.seq} (none recorded): ${INTERRUPTED_TOOL_RESULT}`);
  }
  return lines.join("\n");
}

export const COMPACT_SOFT_FRACTION = 0.7;
export const COMPACT_HARD_FRACTION = 0.9;
const COMPACT_HEADROOM_FRACTION = 0.3;
export const COMPACT_KEEP_PERCENT = {
  min: 1,
  default: Math.round((COMPACT_SOFT_FRACTION - COMPACT_HEADROOM_FRACTION) * 100),
  max: Math.round(COMPACT_SOFT_FRACTION * 100) - 1,
};

export function overBudgetFraction(history: Item[], maxTokens: number, fraction: number): boolean {
  return estimateHistoryTokens(history) > maxTokens * fraction;
}

export interface CompactionPlan {
  toSummarize: Item[];
  kept: Item[];
  reuse?: Item;
}

export function planCompaction(
  history: Item[],
  maxTokens: number,
  keepRecentTokenFraction: number,
  reuseBudgetTokens: number = maxTokens,
): CompactionPlan | null {
  const latestSummary = history.findLast((entry) => contextSummary(entry));
  const latestPayload = latestSummary ? contextSummary(latestSummary) : null;
  const afterSummary = history.filter((entry) => {
    if (contextSummary(entry)) return false;
    return latestPayload ? entry.seq > latestPayload.throughSeq : true;
  });
  const keepRecentTokens = Math.floor(maxTokens * keepRecentTokenFraction);
  if (latestSummary && estimateHistoryTokens([latestSummary, ...afterSummary]) <= reuseBudgetTokens) {
    return { toSummarize: [], kept: [latestSummary, ...afterSummary], reuse: latestSummary };
  }

  const keptCount = recentItemCountWithinBudget(afterSummary, keepRecentTokens);
  let overflowCount = Math.max(0, afterSummary.length - keptCount);
  const overflowCalls = new Set(
    afterSummary.slice(0, overflowCount).flatMap((e) => (e.kind === "ToolCall" && e.callId ? [e.callId] : [])),
  );
  const neededCalls = new Set(
    afterSummary
      .slice(overflowCount)
      .flatMap((e) => (e.kind === "ToolResult" && e.callId && overflowCalls.has(e.callId) ? [e.callId] : [])),
  );
  while (overflowCount > 0) {
    const last = afterSummary[overflowCount - 1]!;
    if (neededCalls.size === 0) {
      if (last.kind !== "ToolCall" || !last.callId) break;
      if (afterSummary.slice(0, overflowCount).some((e) => e.kind === "ToolResult" && e.callId === last.callId)) break;
    }
    if (last.kind === "ToolCall" && last.callId) neededCalls.delete(last.callId);
    else if (last.kind === "ToolResult" && last.callId && overflowCalls.has(last.callId)) neededCalls.add(last.callId);
    overflowCount -= 1;
  }
  const overflow = afterSummary.slice(0, overflowCount);
  const toSummarize = latestSummary ? [latestSummary, ...overflow] : overflow;
  if (!overflow.length) return null;
  return { toSummarize, kept: afterSummary.slice(overflowCount) };
}

export function compactedSinceLastTurn(history: readonly Item[]): boolean {
  const summary = history.findLast((item) => contextSummary(item));
  if (!summary) return false;
  const lastTurn = history.findLast((item) => item.kind === "UserMessage" && !isOverheard(item));
  return !lastTurn || lastTurn.seq < summary.seq;
}

export function compactionThroughSeq(items: Item[]): number {
  return items.reduce((max, entry) => {
    const summary = contextSummary(entry);
    return Math.max(max, summary ? summary.throughSeq : entry.seq);
  }, -1);
}

export function deterministicCompactSummary(history: Item[]): string {
  const throughSeq = compactionThroughSeq(history);
  const body = headTailSlice(compactTranscript(history), FALLBACK_SUMMARY_BODY_CHARS, FALLBACK_SUMMARY_TAIL_CHARS);
  return `Compacted ${history.length} prior entr${history.length === 1 ? "y" : "ies"} through seq ${throughSeq}.\n${body}`;
}

export const MAX_COMPACT_SUMMARY_CHARS = MAX_COMPACT_ENTRY_CHARS - CHAINED_SUMMARY_PREFIX_HEADROOM;

export function validateCompactSummary(candidate: string | undefined): string {
  const text = candidate?.trim();
  if (!text) throw new Error("Compaction returned an empty summary");
  if (text.length > MAX_COMPACT_SUMMARY_CHARS) throw new Error("Compaction summary exceeds the character limit");
  return text;
}
