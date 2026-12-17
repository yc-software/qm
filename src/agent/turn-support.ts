import type { MessageSource } from "../../plugins/chassis/src/client-surface.ts";
import { steerWithheldItem } from "../core/turn-error.ts";
import type { ResumableToolCall } from "../core/turn-resume.ts";
import { toolReplayText, type ReplayImageRef } from "./replay.ts";
import type { ToolContextRef } from "./agent-tools.ts";
import type { AgentTurnInput, ApprovedToolCall } from "./agent.ts";
import { errMessage, swallowAs } from "../util/errors.ts";
import { INTERRUPTED_TOOL_RESULT } from "./context-compaction.ts";
import type { Item, NewItem } from "../sessions/items.ts";
import { DuplicateCallError } from "../sessions/session-store.ts";
import { JobLeftRunning, type ExecJob } from "../sandbox/exec-process-session.ts";
import type { StepFields } from "./step-recorder.ts";
import type { SelfApiCall } from "../tools/self-api.ts";
import { APPROVED_ACTION_HEADER, API_ACTION_TOOL } from "../api/contract.ts";

type SelfApiMethod = Parameters<SelfApiCall>[0];

export type BridgedTool = {
  name: string;
  description: string;
  parameters: unknown;
  execute(
    callId: string,
    args: unknown,
  ): Promise<{
    content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>;
    terminate?: boolean;
  }>;
};

export interface SteerIntake {
  text: string;
  display?: string;
  prompt?: string;
  ts?: string;
  attachments?: AgentTurnInput["attachments"];
  images?: AgentTurnInput["images"];
  author?: string;
  speakerId?: string;
  authorName?: string;
  source?: MessageSource;
  withheld?: boolean;
  acknowledge?: () => Promise<void>;
}

export function imageRefs(images: AgentTurnInput["images"]): { images?: ReplayImageRef[] } {
  if (!images?.length) return {};
  return {
    images: images.map((image) => ({
      mimeType: image.mimeType,
      ...(image.artifactId ? { artifactId: image.artifactId } : {}),
    })),
  };
}

export async function recordSteerIntake(turn: AgentTurnInput, steer: SteerIntake): Promise<void> {
  if (steer.withheld) await turn.emit(steerWithheldItem(steer.authorName ?? steer.author ?? "", steer.source));
  else
    await turn.emit({
      kind: "SteeringMessage",
      text: steer.text,
      author: steer.author ?? null,
      body: {
        ...(steer.authorName ? { name: steer.authorName } : {}),
        ...(steer.display?.trim() ? { display: steer.display } : {}),
        ...(steer.speakerId ? { speakerId: steer.speakerId } : {}),
        ...(steer.source ? { source: steer.source } : {}),
        ...(steer.prompt !== undefined && steer.prompt !== steer.text ? { prompt: steer.prompt } : {}),
        ...(steer.ts ? { ts: steer.ts } : {}),
        ...(steer.attachments?.length ? { attachments: steer.attachments } : {}),
        ...imageRefs(steer.images),
      },
    });
  await steer.acknowledge?.().catch(swallowAs("steer acknowledge", undefined));
}

const STOPPED_FALLBACK_REASON = "unexpectedly";

export async function recordStoppedTurn(
  turn: AgentTurnInput,
  partial: string,
  reason: string = STOPPED_FALLBACK_REASON,
  replay: StepFields | null = null,
  stoppedByUser = false,
): Promise<Item | null> {
  if (turn.shutdown?.aborted && !stoppedByUser) return null;
  const cancelSignal = turn.runCancel !== undefined ? turn.runCancel : turn.cancel;
  const cancelled = cancelSignal?.aborted === true && !stoppedByUser;
  const answer = partial.trim()
    ? await turn.emit({
        kind: "AgentMessage",
        text: partial,
        step: replay?.step ?? null,
        body: {
          stopped: true,
          ...(cancelled ? { cancelled: true } : {}),
          ...replay?.body,
        },
      })
    : null;
  const note = await turn.emit({ kind: "Stop", body: { reason } });
  return note ?? answer;
}

type ToolResultContent = NonNullable<Awaited<ReturnType<BridgedTool["execute"]>>["content"]>;

export interface ResumedToolResult {
  history: Item[];
  messages: Array<{
    role: "toolResult";
    toolCallId: string;
    toolName: string;
    content: ToolResultContent;
    isError: boolean;
    timestamp: number;
  }>;
}

export interface ApprovedToolCallOutcome {
  items: Item[];
  text: string;
  isError: boolean;
}

function toolCallRoute(
  call: ResumableToolCall,
  tools: readonly BridgedTool[],
  viaConnector: boolean,
): { tool: BridgedTool; args: unknown } | null {
  const direct = tools.find((candidate) => candidate.name === call.tool);
  if (direct) return { tool: direct, args: call.input };
  if (!viaConnector) return null;
  const connector = tools.find((candidate) => candidate.name === "mcp_call");
  return connector ? { tool: connector, args: { tool: call.tool, args: call.input } } : null;
}

const ALREADY_RAN = "[error] this approved call was already started earlier, so it was not run again";

async function runToolCallOnce(
  call: ResumableToolCall,
  ref: ToolContextRef,
  tools: readonly BridgedTool[],
  opts: {
    cancel?: AbortSignal;
    fresh?: Record<string, unknown>;
    notRun: (reason: "unavailable" | "cancelled") => string;
    fallbackBody?: Record<string, unknown>;
  },
): Promise<ApprovedToolCallOutcome & { result?: Item; content: ToolResultContent }> {
  const emit = ref.emit;
  const abortSignal = ref.abortSignal;
  const tag = opts.fresh ?? {};
  const items: Item[] = [];
  let result: Item | undefined;
  const append = async (item: NewItem) => {
    const saved = await emit?.(item);
    if (saved) items.push(saved);
    return saved;
  };
  const hasCall = () => items.some((item) => item.kind === "ToolCall");
  const recordCall = async () => {
    if (opts.fresh && !hasCall())
      await append({ kind: "ToolCall", tool: call.tool, callId: call.callId, body: { ...call.input, ...tag } });
  };
  const recordResult = async (isError: boolean, text: string, fallback = true) => {
    await recordCall();
    result = await append({
      kind: "ToolResult",
      tool: call.tool,
      callId: call.callId,
      isError,
      text,
      body: { ...(fallback ? opts.fallbackBody : {}), ...tag },
    });
  };
  ref.emit = async (item) => {
    if (item.kind === "ToolCall") {
      if (!opts.fresh || item.callId === call.callId) return undefined;
      return emit?.(item);
    }
    if (item.kind !== "ToolResult" || result || (opts.fresh && item.callId !== call.callId)) return emit?.(item);
    await recordCall();
    result = await append({ ...item, body: { ...item.body, ...tag } });
    return result;
  };
  ref.abortSignal = opts.cancel;
  let text: string;
  let content: ToolResultContent;
  let isError = true;
  try {
    const route = toolCallRoute(call, tools, !!opts.fresh);
    if (!route || opts.cancel?.aborted) {
      const reason = route ? "cancelled" : "unavailable";
      console.error(
        `[agent] ${opts.fresh ? "approved call" : "resume"}: ${call.tool} ${reason}; call ${call.callId} did not run`,
      );
      text = opts.notRun(reason);
      content = [{ type: "text", text }];
      if (!result) await recordResult(true, text);
    } else {
      try {
        await recordCall();
      } catch (error) {
        if (!(error instanceof DuplicateCallError)) throw error;
        console.error(`[agent] approved call: ${call.tool} call ${call.callId} was already recorded; not run again`);
        return { items, text: ALREADY_RAN, content: [{ type: "text", text: ALREADY_RAN }], isError: true };
      }
      const returned = await route.tool.execute(call.callId, route.args);
      content = returned.content ?? [];
      text = content.flatMap((block) => (typeof block.text === "string" ? [block.text] : [])).join("\n");
      isError = false;
      if (!result) await recordResult(isError, toolReplayText(returned) ?? text);
    }
  } catch (error) {
    if (error instanceof JobLeftRunning) throw error;
    isError = result ? result.isError === true : true;
    text = result ? (result.text ?? "") : `[error] ${errMessage(error)}`;
    content = [{ type: "text", text }];
    if (!result) await recordResult(isError, text, false);
  } finally {
    ref.emit = emit;
    ref.abortSignal = abortSignal;
  }
  if (result?.isError === true) isError = true;
  if (result) ref.jobs?.saved(call.callId);
  return { items, text, content, isError, ...(result ? { result } : {}) };
}

function attachRoute(name: string, job: ExecJob, jobs: ToolContextRef["jobs"]): BridgedTool[] {
  if (!jobs) return [];
  return [{ name, description: "", parameters: {}, execute: (callId, args) => jobs.attach(callId, args, job) }];
}

export async function resumeInterruptedToolCalls(
  turn: AgentTurnInput,
  ref: ToolContextRef,
  tools: readonly BridgedTool[],
  cancel = turn.cancel,
): Promise<ResumedToolResult | null> {
  const resumed: ResumedToolResult = { history: [...turn.history], messages: [] };
  for (const call of turn.resumeToolCalls ?? []) {
    const { job } = call;
    const route = job ? attachRoute(call.tool, job, ref.jobs) : tools;
    const ran = await runToolCallOnce(call, ref, route, {
      ...(cancel ? { cancel } : {}),
      notRun: () => INTERRUPTED_TOOL_RESULT,
      fallbackBody: { interrupted: true },
    });
    const recorded = ran.result;
    if (!recorded) continue;
    if (!ran.isError)
      console.log(
        `[agent] resume: ${job ? "collected running" : "re-ran retry-safe"} ${call.tool} call ${call.callId} as seq ${recorded.seq}`,
      );
    resumed.history.push(recorded);
    resumed.messages.push({
      role: "toolResult",
      toolCallId: call.callId,
      toolName: call.tool,
      content: ran.content,
      isError: ran.isError,
      timestamp: recorded.createdAt,
    });
  }
  return resumed.messages.length ? resumed : null;
}

function approvedApiTool(call: ApprovedToolCall, ref: ToolContextRef): BridgedTool {
  return {
    name: API_ACTION_TOOL,
    description: "",
    parameters: {},
    async execute() {
      const selfApi = ref.current?.selfApi;
      if (!selfApi) throw new Error("the approved request can't be sent from this turn");
      const { method, path, body } = call.input as { method: SelfApiMethod; path: string; body?: unknown };
      const response = await selfApi(method, path, body, ref.abortSignal, {
        [APPROVED_ACTION_HEADER]: call.requestId,
      });
      const text = `HTTP ${response.status}\n${typeof response.body === "string" ? response.body : JSON.stringify(response.body)}`;
      if (response.status >= 400) throw new Error(text);
      return { content: [{ type: "text", text }] };
    },
  };
}

export async function runApprovedToolCall(
  call: ApprovedToolCall,
  ref: ToolContextRef,
  tools: readonly BridgedTool[],
  opts: { cancel?: AbortSignal },
): Promise<ApprovedToolCallOutcome> {
  if (call.tool === API_ACTION_TOOL) tools = [approvedApiTool(call, ref)];
  const { items, text, isError } = await runToolCallOnce(call, ref, tools, {
    ...opts,
    fresh: { approvedRequestId: call.requestId },
    notRun: (reason) =>
      reason === "unavailable"
        ? `[error] the approved tool ${call.tool} is not available on this turn, so it did not run`
        : "[error] the turn was cancelled before the approved call ran",
  });
  return { items, text, isError };
}

export function approvedCallSteerNote(
  outcome: { summary: string; approver: string },
  ran: ApprovedToolCallOutcome,
  withResult: boolean,
): string {
  const head =
    `[system] ${outcome.approver} approved the pending call ${outcome.summary}, and QM ran it exactly as approved` +
    (ran.isError ? "; it returned an error" : "");
  return withResult
    ? `${head}. Result:\n${ran.text}\nDo not call it again; continue with this result.`
    : `${head}. Its result is recorded in this conversation. Do not call it again.`;
}

export function deniedCallSteerNote(outcome: { summary: string; approver: string }): string {
  return `[system] ${outcome.approver} declined the pending call ${outcome.summary}, so it did not run. Do not retry it unless they ask again.`;
}
