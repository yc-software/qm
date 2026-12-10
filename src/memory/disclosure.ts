import { AsyncLocalStorage } from "node:async_hooks";
import type { Principal, ScopeId } from "../types.ts";
import { isSharedScope, parseScopeId, personalScope } from "../types.ts";
import { samePerson } from "../directory/person.ts";
import type { ScopedConfigStore } from "../resolution/config-store.ts";
import type { CurrentScopeMembers, IsCurrentSharedScopeMember } from "../resolution/scope-membership.ts";
import { MemoryFactsMissing, parseFactId, renderFacts, type MemoryFact, type MemoryProvenance } from "./facts.ts";
import { queryFacts, type MemoryService } from "./memory-service.ts";
import type { PageChange } from "./pages.ts";
import { swallow, swallowAs } from "../util/errors.ts";
import { onTeam, type TurnTeam } from "../teams/teams.ts";

export interface MemoryDisclosure {
  actor: Principal;
  targetScope: ScopeId;
  nativeScopes: readonly ScopeId[];
  audience: readonly Principal[];
  open: boolean;
  sharedRead?: {
    members: readonly Principal[];
    membershipControlsScope(scope: ScopeId): Promise<boolean>;
    teams(principals: string[]): Promise<TurnTeam[]> | undefined;
  };
  memberRooms?: () => Promise<ReadonlyMap<ScopeId, unknown>>;
  notebookOnly?: boolean;
  config?: Pick<ScopedConfigStore, "resolveSharingPostureDurable">;
  isCurrentSharedScopeMember?: IsCurrentSharedScopeMember;
  currentScopeMembers?: CurrentScopeMembers;
}

export function memoryDisclosurePolicy(input: MemoryDisclosure) {
  const decisions = new Map<string, Promise<boolean>>();
  const once = (key: string, read: () => Promise<boolean>) => {
    let decision = decisions.get(key);
    if (!decision) {
      decision = read().catch(swallowAs(`memory disclosure: ${key}`, false));
      decisions.set(key, decision);
    }
    return decision;
  };
  let currentAudience: Promise<readonly Principal[]> | undefined;
  let memberRooms: Promise<ReadonlyMap<ScopeId, unknown>> | undefined;
  const audience = () =>
    (currentAudience ??=
      input.targetScope === personalScope(input.actor.id)
        ? Promise.resolve(input.audience)
        : (input
            .currentScopeMembers?.(input.targetScope)
            .then((members) => members ?? [])
            .catch(swallowAs("memory disclosure: audience", [])) ?? Promise.resolve([])));
  const native = (scope: ScopeId) => input.nativeScopes.includes(scope);
  const sharedRoom = isSharedScope(input.targetScope);
  function entitled(person: Principal, scope: ScopeId): Promise<boolean> {
    return once(`member:${person.id}:${scope}`, async () => {
      const { kind, ref } = parseScopeId(scope);
      if (person.type !== "internal") return false;
      if (kind === "personal") return !sharedRoom && samePerson(person.id, ref);
      if (kind === "org" || kind === "persona") return native(scope);
      if (kind === "team") return native(scope) && person.teamIds?.includes(ref) === true;
      if (scope === input.targetScope && native(scope)) return true;
      return (await input.isCurrentSharedScopeMember?.(person.id, scope)) === true;
    });
  }
  async function allEntitled(scope: ScopeId, members = input.audience): Promise<boolean> {
    return members.length > 0 && (await Promise.all(members.map((person) => entitled(person, scope)))).every(Boolean);
  }
  async function narrow(scope: ScopeId): Promise<boolean> {
    return native(scope) && (await entitled(input.actor, scope)) && (await allEntitled(scope));
  }
  function sourceAllowed(source: ScopeId): Promise<boolean> {
    return once(`source:${source}`, async () => {
      if (input.memberRooms && isSharedScope(source)) return (await (memberRooms ??= input.memberRooms())).has(source);
      if (!(await entitled(input.actor, source))) return false;
      if (
        source === input.targetScope ||
        (native(source) && ["org", "team", "persona"].includes(parseScopeId(source).kind ?? ""))
      )
        return allEntitled(source);
      if (!input.open || !input.config) return false;
      const personal = personalScope(input.actor.id);
      if ((await input.config.resolveSharingPostureDurable(personal, input.targetScope)) !== "open") return false;
      if ((await input.config.resolveSharingPostureDurable(personal, source)) !== "open") return false;
      return allEntitled(source, [...(await audience())]);
    });
  }
  return {
    async narrow(scope: ScopeId) {
      try {
        return await narrow(scope);
      } catch (e) {
        swallow("memory disclosure: narrow", e);
        return false;
      }
    },
    allows(home: ScopeId, record: MemoryProvenance): Promise<boolean> {
      const { sensitivity, sourceUnknown, sources } = record;
      return once(`allows:${home}:${JSON.stringify([sensitivity, sourceUnknown, sources])}`, async () => {
        if (sharedRoom && parseScopeId(home).kind === "personal") return false;
        const homeAllowed = async () => (await narrow(home)) || (await sourceAllowed(home));
        if ((sourceUnknown || sensitivity === "unknown") && !(await homeAllowed())) return false;
        if (!sources.length) return sourceUnknown && (await homeAllowed());
        return (await Promise.all(sources.map(sourceAllowed))).every(Boolean);
      });
    },
  };
}

export class MemoryRecallWithheld extends Error {
  constructor(scope: ScopeId) {
    super(`memory for ${scope} is withheld from this conversation`);
  }
}

export class MemoryDisclosureDenied extends Error {
  constructor() {
    super("This notebook isn't editable from this conversation. Edit it from an authorized conversation.");
  }
}

interface BoundSourceEvidence {
  readers?: Promise<string[] | undefined>;
  teams?: Promise<TurnTeam[] | undefined>;
}

const readEvidence = new AsyncLocalStorage<Map<MemoryDisclosure, BoundSourceEvidence>>();

export const boundSourceEvidence = () => new Map<MemoryDisclosure, BoundSourceEvidence>();

export function withBoundSourceEvidence<T>(read: () => Promise<T>, shared = readEvidence.getStore()): Promise<T> {
  if (shared) return readEvidence.run(shared, read);
  const evidence = boundSourceEvidence();
  return readEvidence.run(evidence, read).finally(() => evidence.clear());
}

async function mayReadBoundSource(access: MemoryDisclosure, scope: ScopeId): Promise<boolean> {
  const { sharedRead, targetScope, actor } = access;
  const { kind, ref } = parseScopeId(scope);
  if (
    !sharedRead?.members.length ||
    actor.type !== "internal" ||
    sharedRead.members.some((p) => p.type !== "internal") ||
    !access.nativeScopes.includes(scope) ||
    !(scope === targetScope || kind === "org" || kind === "team")
  )
    return false;
  const operation = readEvidence.getStore();
  const evidence = operation?.get(access) ?? {};
  if (!evidence.readers) {
    operation?.set(access, evidence);
    evidence.readers = (async () => {
      const current = await access.currentScopeMembers?.(targetScope);
      if (!current?.length || current.some((p) => p.type !== "internal")) return undefined;
      return [...new Set([actor.id, ...sharedRead.members.map((p) => p.id), ...current.map((p) => p.id)])];
    })();
  }
  const readers = await evidence.readers;
  if (!readers) return false;
  if (kind !== "team") return true;
  evidence.teams ??= (async () => {
    if (!(await sharedRead.membershipControlsScope(targetScope))) return undefined;
    return sharedRead.teams(readers);
  })();
  const team = (await evidence.teams)?.find((row) => row.id === ref);
  return !!team && readers.every((id) => onTeam(team, id));
}

export const boundSourceReadable = (access: MemoryDisclosure, scope: ScopeId): Promise<boolean> =>
  mayReadBoundSource(access, scope).catch(swallowAs("memory disclosure: shared source readership", false));

export function disclosedMemory(memory: MemoryService, access: MemoryDisclosure): MemoryService {
  if (memory.withDisclosure) {
    const view = memory.withDisclosure(access);
    return { ...view, capture: (...args) => memory.capture(...args) };
  }
  const listed = memory.facts?.bind(memory);
  if (!listed) {
    const narrow = (scope: ScopeId) => memoryDisclosurePolicy(access).narrow(scope);
    const withheld = async (scope: ScopeId, sourceId?: string) => {
      const allowed = sourceId ? boundSourceReadable(access, scope) : narrow(scope);
      if (!(await allowed)) throw new MemoryRecallWithheld(scope);
    };
    return {
      ...memory,
      ...(memory.snapshot ? { snapshot: async () => disclosedMemory(await memory.snapshot!(), access) } : {}),
      recall: async (scope, context) => {
        await withheld(scope, context?.sourceId);
        return memory.recall(scope, context);
      },
      query: async (scope, query, limit, context) => {
        await withheld(scope, context?.sourceId);
        return memory.query(scope, query, limit, context);
      },
      read: async (scope) => ((await narrow(scope)) ? memory.read(scope) : ""),
    };
  }
  type Sorted = { shown: MemoryFact[]; veiledPages: Set<string> };
  let shared:
    | { policy: ReturnType<typeof memoryDisclosurePolicy>; readers: number; reads: Map<ScopeId, Promise<Sorted>> }
    | undefined;
  async function sort(policy: ReturnType<typeof memoryDisclosurePolicy>, scope: ScopeId): Promise<Sorted> {
    const facts = await listed!(scope);
    const allowed = await Promise.all(facts.map((fact) => policy.allows(scope, fact)));
    return {
      shown: facts.filter((_, index) => allowed[index]),
      veiledPages: new Set(facts.flatMap((fact, index) => (fact.pageId && !allowed[index] ? [fact.pageId] : []))),
    };
  }
  async function sorted(scope: ScopeId): Promise<Sorted> {
    const slot = (shared ??= { policy: memoryDisclosurePolicy(access), readers: 0, reads: new Map() });
    slot.readers++;
    try {
      let read = slot.reads.get(scope);
      if (!read) slot.reads.set(scope, (read = sort(slot.policy, scope)));
      return await read;
    } finally {
      if (--slot.readers === 0 && shared === slot) shared = undefined;
    }
  }
  const visible = async (scope: ScopeId): Promise<MemoryFact[]> => (await sorted(scope)).shown;
  async function editable(scope: ScopeId, ids: readonly string[]) {
    const policy = memoryDisclosurePolicy(access);
    if (!(await policy.narrow(scope))) throw new MemoryDisclosureDenied();
    const view = await sort(policy, scope);
    const seen = new Set(view.shown.map((fact) => fact.id));
    const hidden = [...new Set(ids.map(parseFactId))].filter((id) => !seen.has(id));
    if (hidden.length) throw new MemoryFactsMissing(hidden);
    return { ...view, policy };
  }
  return {
    ...memory,
    ...(memory.snapshot ? { snapshot: async () => disclosedMemory(await memory.snapshot!(), access) } : {}),
    facts: visible,
    async edit(scope, edits, by, context) {
      await editable(
        scope,
        edits.map((edit) => edit.id),
      );
      await memory.edit!(scope, edits, by, context);
    },
    async delete(scope, ids, by, context) {
      await editable(scope, ids);
      await memory.delete!(scope, ids, by, context);
    },
    ...(memory.pages && memory.changePages
      ? {
          async pages(scope) {
            const [pages, { shown, veiledPages }] = await Promise.all([memory.pages!(scope), sorted(scope)]);
            const filled = new Set(shown.map((fact) => fact.pageId));
            return pages.flatMap((page) => {
              const hidden = veiledPages.has(page.id);
              if (hidden && !filled.has(page.id)) return [];
              return hidden ? [{ ...page, summary: "", veiled: true }] : [page];
            });
          },
          async changePages(scope, changes, by, context) {
            const back = new Set(changes.flatMap((change) => (change.type === "restore" ? change.ids : [])));
            const { shown, veiledPages, policy } = await editable(
              scope,
              changes
                .flatMap((change) => {
                  if (change.type === "edit") return [change.id];
                  return change.type === "move" || change.type === "remove" ? change.ids : [];
                })
                .filter((id) => !back.has(id)),
            );
            const unveiled = (change: PageChange): PageChange[] => {
              if (change.type !== "page" || "key" in change || !veiledPages.has(change.id)) return [change];
              const { summary: _hidden, holding: _over, ...seen } = change;
              return seen.kind || seen.title ? [seen] : [];
            };
            const allowed = changes.flatMap((change) => {
              if (change.type !== "removePage" || !veiledPages.has(change.id)) return unveiled(change);
              const ids = shown.flatMap((fact) => (fact.pageId === change.id ? [fact.id] : []));
              return ids.length ? [{ type: "remove" as const, ids }] : [change];
            });
            const sees = (fact: MemoryFact) => policy.allows(scope, fact);
            const undo = await memory.changePages!(scope, allowed, by, { ...context, sees });
            return undo.flatMap(unveiled);
          },
        }
      : {}),
    read: async (scope) => renderFacts(await visible(scope)),
    async recall(scope, context) {
      const shown = new Set((await visible(scope)).map((fact) => fact.id));
      return (await memory.recall(scope, context)).filter((row) => row.id !== undefined && shown.has(row.id));
    },
    query: async (scope, query, limit = 20, context) =>
      queryFacts(await visible(scope), query, limit, context?.sessionId),
  };
}
