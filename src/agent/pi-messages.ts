import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, TextSignatureV1 } from "@earendil-works/pi-ai";
import type { LlmCallUsage } from "../sessions/session-store.ts";
import type { ProviderTurnError } from "../core/turn-error.ts";
import { providerTurnError } from "../model/provider-error.ts";
import { resolveModel } from "../model/pi-models.ts";
import { goalWorkDigest } from "./goal.ts";

export function sumCacheUsage(
  usages: ReadonlyArray<LlmCallUsage | null>,
): { cacheRead: number; cacheWrite: number; uncachedInput: number } | null {
  let saw = false;
  let cacheRead = 0;
  let cacheWrite = 0;
  let uncachedInput = 0;
  for (const usage of usages) {
    if (!usage) continue;
    saw = true;
    cacheRead += usage.cacheRead;
    cacheWrite += usage.cacheWrite;
    uncachedInput += usage.input;
  }
  return saw ? { cacheRead, cacheWrite, uncachedInput } : null;
}

export type TextPhase = NonNullable<TextSignatureV1["phase"]>;

export function textBlockPhase(block: unknown): TextPhase | undefined {
  if (!block || typeof block !== "object") return undefined;
  const { textSignature } = block as { textSignature?: unknown };
  if (typeof textSignature !== "string" || !textSignature.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(textSignature) as Partial<TextSignatureV1>;
    if (
      parsed.v === 1 &&
      typeof parsed.id === "string" &&
      (parsed.phase === "commentary" || parsed.phase === "final_answer")
    ) {
      return parsed.phase;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function hasFinalAnswerSignature(body: Record<string, unknown> | undefined): boolean {
  if (!body) return false;
  if (textBlockPhase(body.textBlock) === "final_answer") return true;
  return Array.isArray(body.parts) && body.parts.some((part) => textBlockPhase(part) === "final_answer");
}

function textBlocksOf(content: unknown): Array<{ text: string; phase: TextPhase | undefined }> {
  if (!Array.isArray(content)) return [];
  return content.flatMap((c) =>
    c &&
    typeof c === "object" &&
    (c as { type?: unknown }).type === "text" &&
    typeof (c as { text?: unknown }).text === "string"
      ? [{ text: (c as { text: string }).text, phase: textBlockPhase(c) }]
      : [],
  );
}

export function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  return textBlocksOf(content)
    .map((block) => block.text)
    .join("");
}

export function finalTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  const blocks = textBlocksOf(content);
  const finals = blocks.filter((block) => block.phase === "final_answer");
  const chosen = finals.length ? finals : blocks.filter((block) => block.phase !== "commentary");
  return chosen.map((block) => block.text).join("");
}

export function guidesOf(message: unknown): string[] {
  const guides = (message as { details?: { guides?: unknown } } | undefined)?.details?.guides;
  return Array.isArray(guides) ? guides.filter((id): id is string => typeof id === "string") : [];
}

export function piGoalWork(messages: ReadonlyArray<unknown>, maxChars?: number): string {
  const lines: string[] = [];
  for (const m of messages as ReadonlyArray<{ role?: string; content?: unknown; toolName?: string }>) {
    if (m.role === "toolResult") lines.push(`tool_result ${m.toolName ?? ""}: ${textFromContent(m.content)}`);
    else if (m.role === "user" || m.role === "assistant") {
      const said = textFromContent(m.content);
      if (said) lines.push(`${m.role}: ${said}`);
      for (const c of Array.isArray(m.content) ? m.content : [])
        if ((c as { type?: string }).type === "toolCall")
          lines.push(
            `tool_call ${(c as { name?: string }).name ?? ""}: ${JSON.stringify((c as { arguments?: unknown }).arguments ?? {})}`,
          );
    }
  }
  return goalWorkDigest(lines, maxChars);
}

export type AssistantTextSession = Pick<AgentSession, "messages">;

export function piFailedAssistant(session: AssistantTextSession): AssistantMessage | undefined {
  const lastAssistant = [...session.messages].reverse().find((m) => m.role === "assistant") as
    AssistantMessage | undefined;
  return lastAssistant?.stopReason === "error" ? lastAssistant : undefined;
}

function lastInputTokens(session: AssistantTextSession, failed: AssistantMessage): number | undefined {
  const ok = [...session.messages]
    .reverse()
    .find((m) => m !== failed && m.role === "assistant" && (m as AssistantMessage).stopReason !== "error") as
    AssistantMessage | undefined;
  const u = ok?.usage;
  return u ? u.input + u.cacheRead + u.cacheWrite : undefined;
}

export function piAssistantFailure(session: AssistantTextSession): ProviderTurnError | null {
  const failed = piFailedAssistant(session);
  if (!failed) return null;
  const contextWindow = (
    failed.model ? (resolveModel(failed.model) as { contextWindow?: number } | undefined) : undefined
  )?.contextWindow;
  return providerTurnError(failed, { contextWindow, lastInputTokens: lastInputTokens(session, failed) });
}

function lastAssistantMessage(session: AssistantTextSession): AssistantMessage | undefined {
  return [...session.messages]
    .reverse()
    .find(
      (m): m is AssistantMessage =>
        m.role === "assistant" &&
        !(
          (m as AssistantMessage).stopReason === "aborted" &&
          Array.isArray((m as AssistantMessage).content) &&
          (m as AssistantMessage).content.length === 0
        ),
    );
}

export function piLastAssistantHasFinalAnswer(session: AssistantTextSession): boolean {
  const last = lastAssistantMessage(session);
  return Boolean(
    last && Array.isArray(last.content) && last.content.some((block) => textBlockPhase(block) === "final_answer"),
  );
}

export function piLastAssistantText(session: AssistantTextSession): string | undefined {
  const last = lastAssistantMessage(session);
  if (!last || !Array.isArray(last.content)) return undefined;
  return finalTextFromContent(last.content).trim() || undefined;
}

export function piLastAssistantTextOrThrow(session: AssistantTextSession): string | undefined {
  const err = piAssistantFailure(session);
  if (err) throw err;
  return piLastAssistantText(session);
}

export function messagesSince(session: AssistantTextSession, messagesBefore?: number): AssistantTextSession {
  return messagesBefore === undefined
    ? session
    : ({ messages: session.messages.slice(messagesBefore) } as AssistantTextSession);
}

export function piRoundFailed(session: AssistantTextSession, messagesBefore: number): boolean {
  return !!piFailedAssistant(messagesSince(session, messagesBefore));
}

export function piTurnError(session: AssistantTextSession, thrown: unknown, messagesBefore?: number): Error {
  const detailed = piAssistantFailure(messagesSince(session, messagesBefore));
  if (detailed) return detailed;
  return thrown instanceof Error ? thrown : new Error(String(thrown));
}
