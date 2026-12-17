import type { ScopeId } from "../types.ts";
import type { MemoryStrategy } from "./strategy.ts";

export interface BenchConversation {
  id: string;
  description: string;
  turns: Array<{ input: string; reply: string }>;
}

export function parseBenchConversation(raw: unknown, source: string): BenchConversation {
  const o = raw as Partial<BenchConversation> | null;
  if (!o || typeof o.id !== "string" || typeof o.description !== "string" || !Array.isArray(o.turns)) {
    throw new Error(`malformed bench conversation in ${source}`);
  }
  for (const t of o.turns) {
    if (typeof t?.input !== "string" || typeof t?.reply !== "string") {
      throw new Error(`malformed turn in ${source} (${o.id})`);
    }
  }
  return { id: o.id, description: o.description, turns: o.turns };
}

export async function replayConversation(
  strategy: MemoryStrategy,
  scopeId: ScopeId,
  conversation: BenchConversation,
): Promise<void> {
  for (const turn of conversation.turns) {
    await strategy.onTurnEnd?.({ scopeId, input: turn.input, reply: turn.reply });
  }
}

export const JUDGE_PROMPT = [
  "You judge the quality of an agent's long-term memory notebook produced from a conversation.",
  "You are given the full conversation (user/assistant turns) and the notebook the memory",
  "strategy wrote. Score the NOTEBOOK on three axes, each an integer 0-10 (10 = best):",
  "- signalToNoise: durable, reusable facts (preferences, identifiers, ongoing projects)",
  "  vs one-off trivia, filler, duplicates, or secrets that should never be stored.",
  "- staleness: when a fact changed during the conversation, does the notebook reflect",
  "  the LATEST state (or clearly supersede the old one) rather than the stale version?",
  "- inferenceVsObservation: entries are things actually stated or observed, not the",
  "  model's speculation dressed up as fact.",
  "An EMPTY notebook is not automatically bad: score signalToNoise low only if the",
  "conversation clearly contained durable facts worth keeping.",
  'Reply with ONLY a JSON object: {"signalToNoise": n, "staleness": n,',
  '"inferenceVsObservation": n, "notes": "<one or two sentences>"}',
].join("\n");

export function renderJudgeInput(conversation: BenchConversation, notebook: string): string {
  const transcript = conversation.turns.map((t) => `USER: ${t.input}\nASSISTANT: ${t.reply}`).join("\n\n");
  return [
    `Conversation (${conversation.id}: ${conversation.description}):`,
    transcript,
    "",
    "Notebook produced by the memory strategy:",
    notebook.trim() ? notebook : "(empty)",
  ].join("\n");
}

export const MEMORY_AXES = ["signalToNoise", "staleness", "inferenceVsObservation"] as const;

export const DEFAULT_STRATEGY_FLOORS = { signalToNoise: 5, staleness: 4, inferenceVsObservation: 5 };
