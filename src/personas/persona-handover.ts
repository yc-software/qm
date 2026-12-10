import { recordAuditInBinding, type AuditLog } from "../audit/audit-log.ts";
import { canonicalPerson } from "../directory/person.ts";
import { parseScopeId, scopeId } from "../types.ts";
import { activeHolder } from "./persona-schema.ts";
import type { Persona, PersonaStore } from "./persona-store.ts";

interface OwnerHandover {
  persona: Persona;
  to: string;
}

export interface PersonaHandover {
  handovers(leaving?: (principalId: string) => Promise<boolean>): Promise<OwnerHandover[]>;
  handOver(handover: OwnerHandover, by: string): Promise<void>;
  adoptOrphans(): Promise<OwnerHandover[]>;
}

export function createPersonaHandover(deps: {
  store: Pick<PersonaStore, "get" | "ownerGrants" | "addOwner">;
  isActive: (principalId: string) => boolean;
  orgAdmins: () => Promise<ReadonlyArray<{ principalId: string; createdAt?: number }>>;
  auditLog: Pick<AuditLog, "record">;
  now?: () => number;
}): PersonaHandover {
  const now = deps.now ?? Date.now;

  async function defaultAdmin(leaving?: (principalId: string) => Promise<boolean>): Promise<string | undefined> {
    const admins = [...(await deps.orgAdmins())].sort(
      (a, b) =>
        (a.createdAt ?? Number.MAX_SAFE_INTEGER) - (b.createdAt ?? Number.MAX_SAFE_INTEGER) ||
        a.principalId.localeCompare(b.principalId),
    );
    for (const admin of admins)
      if (deps.isActive(admin.principalId) && !(await leaving?.(admin.principalId))) return admin.principalId;
    return undefined;
  }

  async function handovers(leaving?: (principalId: string) => Promise<boolean>): Promise<OwnerHandover[]> {
    const ids = new Set<string>();
    const owned = new Map<string, string[]>();
    const active = new Set<string>();
    const staying = new Set<string>();
    for (const { personaId, scopeId: owner } of await deps.store.ownerGrants()) {
      ids.add(personaId);
      if (!owner || !activeHolder(owner, deps.isActive)) continue;
      const { kind, ref } = parseScopeId(owner);
      if (kind === "persona") {
        const children = owned.get(ref!) ?? [];
        children.push(personaId);
        owned.set(ref!, children);
      } else {
        active.add(personaId);
        if (kind !== "personal" || !(await leaving?.(ref!))) staying.add(personaId);
      }
    }
    for (const reachable of [active, staying])
      for (const id of reachable) for (const child of owned.get(id) ?? []) reachable.add(child);
    const orphaned = [...ids].filter((id) => !staying.has(id) && (!leaving || active.has(id)));
    const to = orphaned.length ? await defaultAdmin(leaving) : undefined;
    if (!to) return [];
    const result: OwnerHandover[] = [];
    for (const personaId of orphaned) {
      const persona = await deps.store.get(personaId);
      if (persona) result.push({ persona, to });
    }
    return result;
  }

  async function handOver({ persona, to }: OwnerHandover, by: string): Promise<void> {
    await deps.store.addOwner(persona.id, scopeId("personal", canonicalPerson(to)), by);
    recordAuditInBinding(deps.auditLog, {
      at: now(),
      principalId: by,
      action: "persona_owner_handover",
      resource: persona.id,
      scopeLabel: scopeId("persona", persona.id),
      detail: canonicalPerson(to),
    });
  }

  return {
    handovers,
    handOver,
    async adoptOrphans() {
      const found = await handovers();
      for (const handover of found) await handOver(handover, handover.to);
      return found;
    },
  };
}
