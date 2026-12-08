import { isAgentReply, isUserItem, type Item } from "../sessions/items.ts";
import { withCurrentText } from "../sessions/message-revisions.ts";
import type { MemoryService, MemoryRecallContext, RoomNoteRow, RoomNotesInput } from "./memory-service.ts";
import { factCandidate, fromOtherSession, recentCandidates, type MemoryCandidate, type MemoryFact } from "./facts.ts";
import { unitVector, type MemoryEmbedder } from "../model/embeddings.ts";
import type { MemoryVectorStore } from "./postgres-vector-store.ts";
import { disclosedMemory } from "./disclosure.ts";
import { RECALL_MAX_CHARS } from "./notebook.ts";

const TYPICAL_FACT_CHARS = 120;
export const RECALL_LIMIT = Math.ceil((2 * RECALL_MAX_CHARS) / TYPICAL_FACT_CHARS);

export const RECALL_MESSAGE_CHARS = 2000;

export function memoryRecallQuery(message: string, visibleItems: readonly Item[], labelled = true): string {
  const recent = withCurrentText(visibleItems)
    .filter((item) => isUserItem(item) || isAgentReply(item))
    .slice(-4)
    .map((item) => {
      const text = (item.text ?? "").slice(-1000);
      return labelled ? `${isUserItem(item) ? "user" : "assistant"}: ${text}` : text;
    })
    .filter(Boolean)
    .join("\n")
    .slice(-2000);
  const current = message ? message.slice(0, RECALL_MESSAGE_CHARS) : "";
  const formattedCurrent = current && labelled ? `Current message: ${current}` : current;
  return [recent, formattedCurrent].filter(Boolean).join("\n");
}

export function createSemanticMemoryService(
  base: MemoryService,
  resolveEmbedder: () => Promise<MemoryEmbedder | undefined>,
  index?: Pick<MemoryVectorStore, "search"> & Partial<Pick<MemoryVectorStore, "searchRoomNotes" | "fallbackRoomNotes">>,
  opts: { minSimilarity?: number; onError?: (error: unknown) => void } = {},
): MemoryService {
  const queries = new WeakMap<MemoryRecallContext, Promise<{ model: string; vector: number[] } | undefined>>();
  function embedQuery(text: string): Promise<{ model: string; vector: number[] } | undefined> {
    return (async () => {
      const signal = AbortSignal.timeout(8000);
      const embedder = await resolveEmbedder();
      if (!embedder) return undefined;
      const vectors = await embedder.embed([text], signal);
      signal.throwIfAborted();
      return { model: embedder.id, vector: unitVector(vectors[0]) };
    })();
  }
  function queryFor(context: MemoryRecallContext | undefined, fallbackQuery?: string) {
    const contextText = context?.query?.trim().slice(0, 4000);
    if (context && contextText) {
      let pending = queries.get(context);
      if (!pending) {
        pending = embedQuery(contextText);
        queries.set(context, pending);
      }
      return pending;
    }
    const text = fallbackQuery?.trim().slice(0, 4000);
    return text ? embedQuery(text) : undefined;
  }
  function view(notebook: MemoryService): MemoryService {
    return {
      ...notebook,
      withDisclosure: (access) => view(disclosedMemory(notebook, access)),
      ...(notebook.snapshot ? { snapshot: async () => view(await notebook.snapshot!()) } : {}),
      async recall(scope: string, context: MemoryRecallContext = {}): Promise<MemoryCandidate[]> {
        const pending = index && context.query?.trim() ? queryFor(context) : undefined;
        void pending?.catch(() => undefined);
        const recallable = (list: readonly MemoryFact[]) =>
          list.filter((fact) => fromOtherSession(fact, context.sessionId));
        const facts = recallable((await context.disclosedFacts)?.get(scope) ?? (await notebook.facts?.(scope)) ?? []);
        if (!facts.length) return [];
        try {
          const query = await pending;
          if (query && index) {
            const byId = new Map(facts.map((fact) => [fact.id, fact]));
            const matches = await index.search({
              scope,
              ...query,
              ids: facts.map((fact) => fact.id),
              limit: RECALL_LIMIT,
              minSimilarity: opts.minSimilarity,
            });
            return matches.flatMap((match) => {
              const fact = byId.get(match.factId);
              return fact?.updatedAt === match.updatedAt ? [factCandidate(fact)] : [];
            });
          }
          return recentCandidates(facts);
        } catch (error) {
          opts.onError?.(error);
          return recentCandidates(recallable((await notebook.facts?.(scope)) ?? []));
        }
      },
      ...(notebook.roomNotes
        ? {
            async roomNotes(input: RoomNotesInput, context?: MemoryRecallContext): Promise<RoomNoteRow[]> {
              if (input.readScope !== undefined || !input.scopes.length || !input.allowed.length) {
                return notebook.roomNotes!(input, context);
              }
              const limit =
                input.limit !== undefined && Number.isFinite(input.limit) ? Math.max(0, Math.floor(input.limit)) : 0;
              if (!index?.searchRoomNotes || limit <= 0 || !input.query.trim()) {
                return notebook.roomNotes!(input, context);
              }
              const pending = queryFor(context, input.query);
              void pending?.catch(() => undefined);
              try {
                const query = await pending;
                if (!query) return notebook.roomNotes!(input, context);
                return await index.searchRoomNotes({
                  tenant: input.tenant,
                  scopes: input.scopes,
                  allowed: input.allowed,
                  query: input.query,
                  priorIds: input.priorIds,
                  ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
                  ...query,
                  limit,
                  minSimilarity: opts.minSimilarity,
                });
              } catch (error) {
                opts.onError?.(error);
                return index.fallbackRoomNotes ? index.fallbackRoomNotes(input) : notebook.roomNotes!(input, context);
              }
            },
          }
        : {}),
    };
  }
  return view(base);
}
