import type { ScopeId } from "../types.ts";
import type { MemoryCaptureMetadata } from "./facts.ts";
import { classifiedMemory } from "./classification.ts";
import type { ModelUtilities } from "../agent/agent.ts";
import type { MemoryService } from "./memory-service.ts";
import { createPerTurnStrategy } from "./strategies/per-turn.ts";
import { createAgentOnlyStrategy } from "./strategies/agent-only.ts";

export interface MemoryChannelMessage {
  author: string;
  text: string;
}

export interface MemoryStrategy {
  onTurnEnd?(
    ctx: MemoryCaptureMetadata & {
      scopeId: ScopeId;
      input: string;
      reply: string;
      overheard?: readonly MemoryChannelMessage[];
      actorId?: string;
      audienceScopeId?: ScopeId;
      conversationScopeId?: ScopeId;
      sessionId?: string;
      idempotencyKey?: string;
    },
  ): Promise<void>;
  promptLines?(): string[];
}

export const MEMORY_STRATEGY_KINDS = ["per-turn", "agent-only"] as const;
export type MemoryStrategyKind = (typeof MEMORY_STRATEGY_KINDS)[number];

export const DEFAULT_MEMORY_STRATEGY: MemoryStrategyKind = "per-turn";

export function parseMemoryStrategyKind(value: string | undefined): MemoryStrategyKind {
  return MEMORY_STRATEGY_KINDS.find((kind) => kind === value) ?? DEFAULT_MEMORY_STRATEGY;
}

export interface MemoryStrategyDeps {
  agent: ModelUtilities;
  memory: MemoryService;
  captureQuietMs?: number;
  captureMaxTurns?: number;
  onCaptureError?: (e: unknown, scopeId: ScopeId) => void;
}

export function createMemoryStrategy(
  kind: MemoryStrategyKind,
  deps: MemoryStrategyDeps,
): { strategy: MemoryStrategy; memory: MemoryService } {
  const memory = classifiedMemory(deps.memory, deps.agent);
  if (kind === "agent-only") return { strategy: createAgentOnlyStrategy(), memory };
  return {
    strategy: createPerTurnStrategy({
      agent: deps.agent,
      memory,
      ...(deps.captureQuietMs !== undefined ? { captureQuietMs: deps.captureQuietMs } : {}),
      ...(deps.captureMaxTurns !== undefined ? { captureMaxTurns: deps.captureMaxTurns } : {}),
      ...(deps.onCaptureError ? { onCaptureError: deps.onCaptureError } : {}),
    }),
    memory,
  };
}
