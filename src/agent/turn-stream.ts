import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import { piUsageToCallUsage } from "../model/model-runtime.ts";
import type { LlmCallUsage } from "../sessions/session-store.ts";
import type { Item } from "../sessions/items.ts";
import { startPhase } from "../../plugins/chassis/src/error-reporting.ts";
import { swallow } from "../util/errors.ts";
import type { AgentTurnInput } from "./agent.ts";
import { meterGoalCall, meterGrindCall, type GrindMeter } from "./goal.ts";
import { textBlockPhase } from "./pi-messages.ts";
import type { StepRecorder } from "./step-recorder.ts";
import type { TurnSession } from "./turn-session.ts";

export function subscribeTurnStream({
  entry,
  steps,
  turn,
  grindMeter,
  callUsage,
}: {
  entry: TurnSession;
  steps: StepRecorder;
  turn: AgentTurnInput;
  grindMeter: GrindMeter;
  callUsage: Array<LlmCallUsage | null>;
}): () => void {
  return entry.agentSession.subscribe((event) => {
    if (event.type === "message_update" && entry.ref.firstTokenPhase) {
      entry.ref.firstTokenPhase.end();
      entry.ref.firstTokenPhase = undefined;
    }
    if (event.type === "message_start" && (event.message as { role?: string }).role === "assistant") {
      steps.startStreaming();
    } else if (event.type === "message_update" && event.assistantMessageEvent.type === "text_start") {
      void Promise.resolve(turn.onTextBlockStart?.()).catch((e) => swallow("pi: text block start", e));
    } else if (event.type === "message_update" && event.assistantMessageEvent.type === "text_end") {
      const { contentIndex, partial } = event.assistantMessageEvent;
      const phase = textBlockPhase(partial.content[contentIndex]);
      if (phase) void Promise.resolve(turn.onTextBlockEnd?.(phase)).catch((e) => swallow("pi: text block end", e));
    } else if (event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_start") {
      const block = event.assistantMessageEvent.partial.content[event.assistantMessageEvent.contentIndex];
      if (block?.type === "toolCall") turn.onToolCallStart?.(block.name);
    } else if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      turn.onDelta?.(event.assistantMessageEvent.delta);
    } else if (event.type === "message_update" && event.assistantMessageEvent.type === "thinking_delta") {
      const { contentIndex, delta, partial } = event.assistantMessageEvent;
      const block = partial.content[contentIndex];
      if (block?.type === "thinking" && !block.redacted)
        turn.onReasoningDelta?.(steps.streamingStepId(), contentIndex, delta);
    } else if (event.type === "message_end" && (event.message as { role?: string }).role === "assistant") {
      const served = event.message as { usage?: Partial<Usage>; serviceTier?: string };
      const stepModel = entry.agentSession.model;
      const usage = piUsageToCallUsage(served.usage, stepModel, entry.ref.fast, served.serviceTier);
      logInputTransformations(turn.session.id, stepModel?.id, (event.message as AssistantMessage).inputTransformations);
      meterGrindCall(grindMeter, usage);
      const meteredGoal = entry.ref.goal;
      if (meteredGoal?.status === "active") meterGoalCall(meteredGoal, usage);
      callUsage.push(usage);
      entry.ref.firstTokenPhase?.end();
      entry.ref.firstTokenPhase = undefined;
      if ((event.message as AssistantMessage).stopReason === "toolUse") entry.ref.stepPhase = startPhase("step.gap");
    }
  });
}

function logInputTransformations(
  sessionId: string,
  modelId: string | undefined,
  entries: AssistantMessage["inputTransformations"],
): void {
  if (!entries?.length) return;
  const counts = new Map<string, number>();
  for (const { type, reason } of entries) counts.set(`${type}/${reason}`, (counts.get(`${type}/${reason}`) ?? 0) + 1);
  console.error(
    `[pi] input_transformations session=${sessionId} model=${modelId} ${[...counts].map(([k, n]) => `${k}=${n}`).join(" ")} first=${entries[0]!.path}`,
  );
}

export async function recordCapturedRequests({
  entry,
  turn,
  callUsage,
  userEntry,
  effectiveModel,
}: {
  entry: TurnSession;
  turn: AgentTurnInput;
  callUsage: Array<LlmCallUsage | null>;
  userEntry: Item | undefined;
  effectiveModel: string;
}): Promise<void> {
  const captured = entry.ref.llmCapture ?? [];
  entry.ref.llmCapture = undefined;
  if (!turn.recordLlmRequest) return;
  const usageAligned = callUsage.length === captured.length;
  for (let step = 0; step < captured.length; step++) {
    try {
      await turn.recordLlmRequest({
        turnSeq: userEntry?.seq ?? null,
        step,
        model: captured[step]!.transport?.modelId ?? effectiveModel,
        promptEnvelope: captured[step]!.envelope,
        truncated: captured[step]!.truncated,
        transport: captured[step]!.transport ?? null,
        usage: usageAligned ? (callUsage[step] ?? null) : null,
      });
    } catch (e) {
      swallow("pi: llm request record", e);
    }
  }
}
