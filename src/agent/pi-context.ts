import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { toToolDeclaration } from "@earendil-works/pi-ai/utils/transcript";
import { legacyAssistant, type PiReplayMessage, type SeededMessage } from "./replay.ts";

export function continuableContext<M extends { role?: unknown }>(messages: readonly M[]): M[] | null {
  let end = messages.length;
  while (messages[end - 1]?.role === "assistant") end--;
  const role = messages[end - 1]?.role;
  return role === "user" || role === "toolResult" ? messages.slice(0, end) : null;
}

interface PiSystemPromptInternals {
  _baseSystemPromptOptions: object;
  _preparePromptAndToolLoadout(options: object): PiReplayMessage | undefined;
}

export function toPiMessage(m: SeededMessage): PiReplayMessage {
  return m.role === "assistant"
    ? legacyAssistant([{ type: "text", text: m.text }], Date.now())
    : { role: "user", content: [{ type: "text", text: m.text }], timestamp: Date.now() };
}

export function seedRawMessagesIntoSession(session: AgentSession, messages: readonly PiReplayMessage[]): void {
  if (!messages.length) return;
  const internals = session as unknown as PiSystemPromptInternals;
  const system = internals._preparePromptAndToolLoadout({
    ...internals._baseSystemPromptOptions,
    selectedTools: session.getActiveToolNames(),
  });
  const tools = session.agent.state.tools.map(toToolDeclaration);
  const opening = system && tools.length ? { ...system, toolsAdded: tools } : system;
  for (const message of opening ? [opening, ...messages] : messages)
    session.sessionManager.appendMessage(message as Parameters<typeof session.sessionManager.appendMessage>[0]);
  session.refreshContext();
}

export function omitFromModelContext(session: AgentSession, omitted: ReadonlySet<unknown>): void {
  if (!omitted.size) return;
  const manager = session.sessionManager;
  for (const entry of manager.getBranch())
    if (entry.type === "message" && entry.message.role !== "system" && omitted.has(entry.message))
      manager.appendContextEdit(entry.id, null);
  session.refreshContext();
}

export function dropFailedAssistant(session: AgentSession, messagesBefore: number): void {
  const failed = session.agent.state.messages
    .slice(messagesBefore)
    .findLast((m) => m.role === "assistant" && m.stopReason === "error");
  if (failed) omitFromModelContext(session, new Set([failed]));
}
