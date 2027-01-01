import type { SurfaceCache } from "../surface-cache/types.ts";
import type { MemberRecallRoom } from "../directory/directory-store.ts";
import { parseScopeId, type ScopeId } from "../types.ts";
import { swallowAs } from "../util/errors.ts";
import { memoryDisclosurePolicy, type MemoryDisclosure } from "./disclosure.ts";
import { factLine, renderFacts, type MemoryFact } from "./facts.ts";
import type { MemoryRecallContext, MemoryService } from "./memory-service.ts";
import type { RecalledFact } from "./cross-scope.ts";
import { messageKey, previouslyShown } from "./recall-delta.ts";
import type { Item } from "../sessions/items.ts";
import type { Tenant } from "../tenants/context.ts";

export type RecallRooms = ReadonlyMap<ScopeId, MemberRecallRoom>;

export async function readRoomItems(
  input: {
    tenant: Tenant;
    rooms: RecallRooms;
    memory: MemoryService;
    surfaceCache?: Pick<SurfaceCache, "recallRoomMessages">;
    disclosure: MemoryDisclosure;
    context: MemoryRecallContext;
    query?: string;
    history?: readonly Item[];
    held?: Map<ScopeId, Map<string, MemoryFact>>;
    heldMessages?: Map<ScopeId, Map<string, string>>;
  } & ({ tool: "read"; scope: ScopeId; limit?: never } | { tool?: "search"; scope?: ScopeId; limit: number }),
): Promise<RecalledFact[]> {
  const { rooms, context, scope, disclosure, limit } = input;
  const query = input.query ?? context.query ?? "";
  if (scope !== undefined && !rooms.has(scope)) return [];
  const scopes = (scope === undefined ? [...rooms.keys()] : [scope]).filter(
    (id) => parseScopeId(id).kind !== "persona" || !disclosure.nativeScopes.includes(id),
  );
  if (!scopes.length) return [];
  const containers = new Map(
    scopes.flatMap((id) => {
      const container = rooms.get(id)?.container;
      return container ? [[container, id] as const] : [];
    }),
  );
  const previous = previouslyShown(input.history ?? []).filter((shown) => rooms.has(shown.scope));
  const allowed = [
    ...disclosure.nativeScopes.filter((id) => {
      const { kind, ref } = parseScopeId(id);
      return (
        id === disclosure.targetScope || kind === "org" || (kind === "team" && disclosure.actor.teamIds?.includes(ref))
      );
    }),
    ...rooms.keys(),
  ];
  const policy = memoryDisclosurePolicy({ ...disclosure, memberRooms: async () => rooms });
  const prior = previous.flatMap((s) =>
    s.container && s.ts && containers.get(s.container) === s.scope ? [{ container: s.container, ts: s.ts }] : [],
  );
  const noteQuery = input.memory.roomNotes?.(
    {
      tenant: input.tenant,
      scopes,
      allowed,
      query,
      ...(limit === undefined ? {} : { limit }),
      priorIds: previous.flatMap((s) => (s.id && !s.provider ? [s.id] : [])),
      ...(context.sessionId ? { sessionId: context.sessionId } : {}),
      ...(input.tool === "read" ? { readScope: scope } : {}),
    },
    context,
  );
  const messageQuery =
    containers.size && input.tool !== "read" && input.surfaceCache
      ? input.surfaceCache.recallRoomMessages(input.tenant, {
          containers: [...containers.keys()],
          query,
          limit: input.limit,
          prior,
        })
      : undefined;
  const [notes, messages] = await Promise.all([
    (input.tool ? noteQuery : noteQuery?.catch(swallowAs("member room note recall", []))) ?? [],
    (input.tool ? messageQuery : messageQuery?.catch(swallowAs("member room message recall", []))) ?? [],
  ]);
  for (const id of scopes) input.held?.set(id, new Map());
  const facts: RecalledFact[] = [];
  for (const { scope, fact, matched } of notes) {
    if (!rooms.has(scope) || !(await policy.allows(scope, fact))) continue;
    input.held?.get(scope)?.set(fact.id, fact);
    if (matched)
      facts.push({
        scope,
        id: fact.id,
        claim: fact.text,
        text: input.tool ? factLine(fact) : renderFacts([fact]),
        sources: fact.sources,
      });
  }
  const posts: RecalledFact[] = [];
  for (const { container, ts, text, matched } of messages) {
    const scope = containers.get(container);
    if (!scope) continue;
    if (input.heldMessages) {
      const items = input.heldMessages.get(scope) ?? new Map<string, string>();
      items.set(messageKey(container, ts), text);
      input.heldMessages.set(scope, items);
    }
    if (matched) posts.push({ scope, container, ts, text });
  }
  return Array.from({ length: Math.max(facts.length, posts.length) }, (_, i) =>
    [facts[i], posts[i]].filter((row) => row !== undefined),
  ).flat();
}
