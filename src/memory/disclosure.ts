import type { Principal, ScopeId } from "../types.ts";
import { parseScopeId, personalScope } from "../types.ts";
import { samePerson } from "../directory/person.ts";
import type { ScopedConfigStore } from "../resolution/config-store.ts";
import type { CurrentScopeMembers, IsCurrentSharedScopeMember } from "../resolution/scope-membership.ts";
import { MemoryFactsMissing, parseFactId, renderFacts, type MemoryFact, type MemoryProvenance } from "./facts.ts";
import { queryFacts, type MemoryService } from "./memory-service.ts";
import { swallow, swallowAs } from "../util/errors.ts";

export interface MemoryDisclosure {
  actor: Principal;
  targetScope: ScopeId;
  nativeScopes: readonly ScopeId[];
  audience: readonly Principal[];
  open: boolean;
  notebookOnly?: boolean;
  config?: Pick<ScopedConfigStore, "resolveSharingPostureDurable">;
  isCurrentSharedScopeMember?: IsCurrentSharedScopeMember;
  currentScopeMembers?: CurrentScopeMembers;
}

function memoryDisclosurePolicy(input: MemoryDisclosure) {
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
  const audience = () =>
    (currentAudience ??=
      input.targetScope === personalScope(input.actor.id)
        ? Promise.resolve(input.audience)
        : (input
            .currentScopeMembers?.(input.targetScope)
            .then((members) => members ?? [])
            .catch(swallowAs("memory disclosure: audience", [])) ?? Promise.resolve([])));
  const native = (scope: ScopeId) => input.nativeScopes.includes(scope);
  function entitled(person: Principal, scope: ScopeId): Promise<boolean> {
    return once(`member:${person.id}:${scope}`, async () => {
      const { kind, ref } = parseScopeId(scope);
      if (person.type !== "internal") return false;
      if (kind === "personal") return samePerson(person.id, ref);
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
  function sourceAllowed(source: ScopeId, sensitivity: MemoryProvenance["sensitivity"]): Promise<boolean> {
    return once(`source:${source}:${sensitivity}`, async () => {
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
      const members = await audience();
      if (await allEntitled(source, [...members])) return true;
      return (
        sensitivity === "ordinary" &&
        source === personal &&
        members.length > 0 &&
        members.every((person) => person.type === "internal")
      );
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
        const homeAllowed = async () => (await narrow(home)) || (await sourceAllowed(home, "unknown"));
        if ((sourceUnknown || sensitivity === "unknown") && !(await homeAllowed())) return false;
        if (!sources.length) return sourceUnknown && (await homeAllowed());
        return (await Promise.all(sources.map((source) => sourceAllowed(source, sensitivity)))).every(Boolean);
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

export function disclosedMemory(memory: MemoryService, access: MemoryDisclosure): MemoryService {
  if (memory.withDisclosure) {
    const view = memory.withDisclosure(access);
    return { ...view, capture: (...args) => memory.capture(...args) };
  }
  const listed = memory.facts?.bind(memory);
  if (!listed) {
    const narrow = (scope: ScopeId) => memoryDisclosurePolicy(access).narrow(scope);
    const withheld = async (scope: ScopeId) => {
      if (!(await narrow(scope))) throw new MemoryRecallWithheld(scope);
    };
    return {
      ...memory,
      recall: async (scope, context) => {
        await withheld(scope);
        return memory.recall(scope, context);
      },
      query: async (scope, query, limit, context) => {
        await withheld(scope);
        return memory.query(scope, query, limit, context);
      },
      read: async (scope) => ((await narrow(scope)) ? memory.read(scope) : ""),
    };
  }
  let shared: { policy: ReturnType<typeof memoryDisclosurePolicy>; readers: number } | undefined;
  async function sorted(scope: ScopeId): Promise<{ shown: MemoryFact[]; veiledPages: Set<string> }> {
    const slot = (shared ??= { policy: memoryDisclosurePolicy(access), readers: 0 });
    slot.readers++;
    try {
      const facts = await listed!(scope);
      const allowed = await Promise.all(facts.map((fact) => slot.policy.allows(scope, fact)));
      return {
        shown: facts.filter((_, index) => allowed[index]),
        veiledPages: new Set(facts.flatMap((fact, index) => (fact.pageId && !allowed[index] ? [fact.pageId] : []))),
      };
    } finally {
      if (--slot.readers === 0 && shared === slot) shared = undefined;
    }
  }
  const visible = async (scope: ScopeId): Promise<MemoryFact[]> => (await sorted(scope)).shown;
  async function editable(scope: ScopeId, ids: readonly string[]): Promise<Set<string>> {
    if (!(await memoryDisclosurePolicy(access).narrow(scope))) throw new MemoryDisclosureDenied();
    const { shown, veiledPages } = await sorted(scope);
    const seen = new Set(shown.map((fact) => fact.id));
    const hidden = [...new Set(ids.map(parseFactId))].filter((id) => !seen.has(id));
    if (hidden.length) throw new MemoryFactsMissing(hidden);
    return veiledPages;
  }
  return {
    ...memory,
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
              if (!veiledPages.has(page.id)) return [page];
              return filled.has(page.id) ? [{ ...page, summary: "" }] : [];
            });
          },
          async changePages(scope, changes, by, context) {
            const veiledPages = await editable(
              scope,
              changes.flatMap((change) => {
                if (change.type === "edit") return [change.id];
                return change.type === "move" || change.type === "remove" ? change.ids : [];
              }),
            );
            const rewritesVeiled = changes.some(
              (change) =>
                (change.type === "page" || change.type === "removePage") &&
                change.id !== undefined &&
                veiledPages.has(change.id),
            );
            if (rewritesVeiled) throw new MemoryDisclosureDenied();
            return memory.changePages!(scope, changes, by, context);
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
