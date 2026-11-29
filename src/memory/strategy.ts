import { parseScopeId, type ScopeId } from "../types.ts";
import type { MemoryCaptureMetadata } from "./facts.ts";
import { classifiedMemory } from "./classification.ts";
import type { ModelUtilities } from "../agent/agent.ts";
import type { MemoryService } from "./memory-service.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { createPerTurnStrategy } from "./strategies/per-turn.ts";
import { createAgentOnlyStrategy } from "./strategies/agent-only.ts";

export interface MemoryStrategy {
  onTurnEnd?(
    ctx: MemoryCaptureMetadata & {
      scopeId: ScopeId;
      input: string;
      reply: string;
      actorId?: string;
      audienceScopeId?: ScopeId;
      conversationScopeId?: ScopeId;
      sessionId?: string;
      idempotencyKey?: string;
    },
  ): Promise<void>;
  promptLines?(): string[];
}

export type MemoryStrategyKind = "per-turn" | "agent-only";

export const DEFAULT_MEMORY_STRATEGY: MemoryStrategyKind = "per-turn";

export function parseMemoryStrategyKind(value: string | undefined): MemoryStrategyKind {
  return value === "agent-only" ? value : DEFAULT_MEMORY_STRATEGY;
}

export interface MemoryStrategyDeps {
  agent: ModelUtilities;
  memory: MemoryService;
  captureQuietMs?: number;
  captureMaxTurns?: number;
  onCaptureError?: (e: unknown, scopeId: ScopeId) => void;
}

export function withShownSources(memory: MemoryService, sessions: Pick<SessionStore, "shownSources">): MemoryService {
  const shown = async <T extends MemoryCaptureMetadata>(context: T | undefined) =>
    context?.sessionId
      ? {
          ...context,
          shownSources: (await sessions.shownSources(context.sessionId)).filter(
            (source) => parseScopeId(source).kind !== "personal",
          ),
        }
      : context;
  return {
    ...memory,
    ...(memory.withDisclosure
      ? { withDisclosure: (access) => withShownSources(memory.withDisclosure!(access), sessions) }
      : {}),
    capture: async (scope, facts, at, by, context) => memory.capture(scope, facts, at, by, await shown(context)),
    ...(memory.edit
      ? { edit: async (scope, edits, by, context) => memory.edit!(scope, edits, by, await shown(context)) }
      : {}),
  };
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
