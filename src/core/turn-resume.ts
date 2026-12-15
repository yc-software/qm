import type { RuntimeChoice } from "../agent/agent.ts";
import { unrecordedToolResult } from "../agent/context-compaction.ts";
import type { RunStop } from "../runs/run-store.ts";
import { isAgentReply, isOverheard, type Item, type NewItem } from "../sessions/items.ts";
import { isObj } from "../util/objects.ts";
import type { ExecJob } from "../sandbox/exec-process-session.ts";
import { recordedToolArguments } from "../agent/replay.ts";

const differentTurn = (item: Item, turn: Item): boolean =>
  item.turnId !== null && turn.turnId !== null && item.turnId !== turn.turnId;

export interface PartialTurn {
  userSeq: number;
  workEntries: number;
}

function isResumeNote(e: Item): boolean {
  return e.body.resumeNote === true;
}

const isTurnStart = (e: Item): boolean => e.kind === "UserMessage" && !isOverheard(e) && !isResumeNote(e);

export function findTrailingPartialTurn(items: readonly Item[], runId: string | undefined): PartialTurn | null {
  if (!runId) return null;
  let workEntries = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const e = items[i]!;
    if (e.turnId !== null && e.turnId !== runId) continue;
    if (e.kind === "Stop") return null;
    if (isAgentReply(e)) {
      const start = items.slice(0, i).findLast((x) => isTurnStart(x) && (x.turnId === null || x.turnId === runId));
      if (!start || !differentTurn(e, start)) return null;
      continue;
    }
    if (e.kind === "ToolCall" || e.kind === "ToolResult") {
      workEntries += 1;
      continue;
    }
    if (e.kind === "SteeringMessage") return null;
    if (!isTurnStart(e)) continue;
    return e.turnId === runId ? { userSeq: e.seq, workEntries } : null;
  }
  return null;
}

export function overtaken(items: readonly Item[], partial: PartialTurn, runId: string | undefined): boolean {
  return items.some(
    (e) =>
      e.seq > partial.userSeq && e.kind === "UserMessage" && !isOverheard(e) && e.turnId !== null && e.turnId !== runId,
  );
}

export interface RecordedTurn extends PartialTurn {
  answer?: { seq: number; text: string; stopped?: true; bareStop?: true; cancelled?: true; surfaceReplyPending?: true };
}

export function turnAtSeq(items: readonly Item[], userSeq: number): RecordedTurn | null {
  const start = items.findIndex((e) => e.seq === userSeq);
  if (start < 0) return null;
  let workEntries = 0;
  let answer: RecordedTurn["answer"];
  for (let i = start + 1; i < items.length; i++) {
    const e = items[i]!;
    if (differentTurn(e, items[start]!)) continue;
    if (e.kind === "Stop") {
      if (!answer || !answer.stopped) {
        answer = {
          seq: e.seq,
          text: answer?.surfaceReplyPending ? answer.text : "",
          stopped: true,
          bareStop: true,
          ...(answer?.surfaceReplyPending ? { surfaceReplyPending: true } : {}),
        };
      }
      continue;
    }
    if (isAgentReply(e)) {
      answer = {
        seq: e.seq,
        text: (e.text ?? "").trim(),
        ...(e.body.stopped === true ? { stopped: true } : {}),
        ...(e.body.cancelled === true ? { cancelled: true } : {}),
        ...(e.body.surfaceReplyPending === true ? { surfaceReplyPending: true } : {}),
      };
      continue;
    }
    if (e.kind === "ToolCall" || e.kind === "ToolResult" || e.kind === "SteeringMessage") {
      workEntries += 1;
      continue;
    }
    if (e.kind !== "UserMessage" || isOverheard(e) || isResumeNote(e)) continue;
    break;
  }
  return { userSeq, workEntries, ...(answer ? { answer } : {}) };
}

export interface ResumableToolCall {
  callId: string;
  tool: string;
  input: Record<string, unknown>;
  job?: ExecJob;
}

export interface Reconciled {
  settleItems: NewItem<"ToolResult">[];
  resumed: boolean;
  reruns?: ResumableToolCall[];
}

function recordedJob(call: Item): ExecJob | undefined {
  const job = call.body.job;
  if (call.tool !== "execute" || !isObj(job) || typeof job.id !== "string") return undefined;
  return { id: job.id, ...(typeof job.sandboxId === "string" ? { sandboxId: job.sandboxId } : {}) };
}

export function reconcile(history: readonly Item[], turn: PartialTurn, stop?: RunStop): Reconciled {
  if (turn.workEntries === 0) return { settleItems: [], resumed: false };
  const anchor = history.find((e) => e.seq === turn.userSeq);
  const answered = new Set(history.flatMap((e) => (e.kind === "ToolResult" ? [e.callId] : [])));
  const reruns: ResumableToolCall[] = [];
  const dangling = history.flatMap((e) => {
    if (e.kind !== "ToolCall" || !e.callId || answered.has(e.callId) || e.seq <= turn.userSeq) return [];
    if (differentTurn(e, anchor ?? e)) return [];
    const tool = e.tool ?? "tool";
    const job = recordedJob(e);
    if (job) reruns.push({ callId: e.callId, tool, input: recordedToolArguments(e), job });
    return job ? [] : [{ callId: e.callId, tool, retrySafe: e.body.retrySafe, rerun: e.body.rerun }];
  });
  const lone = dangling.length === 1 && dangling[0]!.retrySafe === true ? dangling[0]!.rerun : undefined;
  const rerunLone = isObj(lone) && typeof lone.tool === "string" && isObj(lone.input) && !Array.isArray(lone.input);
  if (rerunLone)
    reruns.push({
      callId: dangling[0]!.callId,
      tool: lone.tool as string,
      input: lone.input as Record<string, unknown>,
    });
  return {
    settleItems: rerunLone
      ? []
      : dangling.map(({ callId, tool }) => ({
          kind: "ToolResult",
          tool,
          callId,
          isError: true,
          text: unrecordedToolResult(stop),
          body: { interrupted: true },
        })),
    resumed: true,
    ...(reruns.length ? { reruns } : {}),
  };
}

export function runtimeSwitchNote(choice: RuntimeChoice | undefined): string {
  const head = choice
    ? `[system] Runtime switched to ${choice.modelId}${choice.fastMode ? " fast" : ""}${
        choice.effortLevel && choice.effortLevel !== "auto" ? `; effort ${choice.effortLevel}` : ""
      }.`
    : "[system] Context was trimmed without a new summary.";
  return `${head} Continue from the recorded work; don't repeat completed actions or ask the user to restate.`;
}
