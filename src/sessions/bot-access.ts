import { samePerson } from "../directory/person.ts";
import type { PersonaService } from "../personas/persona-service.ts";
import type { CurrentScopeMembers, IsCurrentSharedScopeMember } from "../resolution/scope-membership.ts";
import { actsAsScope, isSharedScope, parseScopeId, scopeId, type ScopeId, type Session } from "../types.ts";
import type { SessionStore } from "./session-store.ts";

export type BotAccess = { allowed: true } | { allowed: false; ownerId?: string };

export type BotGatedSession = Pick<Session, "id" | "scopeId" | "personaId" | "botRootId">;

export interface BotAccessDeps {
  personas?: Pick<PersonaService, "role" | "get" | "access">;
  sessions: Pick<SessionStore, "get">;
  completeMembers: CurrentScopeMembers;
  isMember: IsCurrentSharedScopeMember;
}

const ALLOWED: BotAccess = { allowed: true };

export function createBotAccess(deps: BotAccessDeps) {
  async function inRoom(principalId: string, scope: ScopeId): Promise<boolean> {
    if (!isSharedScope(scope)) return true;
    const members = await deps.completeMembers(scope);
    if (members) return members.some((member) => samePerson(member.id, principalId));
    return deps.isMember(principalId, scope);
  }

  async function verdict(principalId: string, personaId: string, scope: ScopeId): Promise<BotAccess> {
    const personas = deps.personas!;
    if (actsAsScope(principalId, scopeId("persona", personaId))) return ALLOWED;
    if (!(await inRoom(principalId, scope))) return { allowed: false };
    if (await personas.role(principalId, personaId, scope)) return ALLOWED;
    if (!(await personas.get(personaId))) return ALLOWED;
    const owner = (await personas.access(personaId))
      .filter((held) => held.role === "owner")
      .map((held) => parseScopeId(held.scopeId))
      .find((held) => held.kind === "personal");
    return { allowed: false, ...(owner ? { ownerId: owner.ref } : {}) };
  }

  function botAccessFor(principalId: string): (session: BotGatedSession) => Promise<BotAccess> {
    const roots = new Map<string, Promise<Session | null>>();
    const verdicts = new Map<string, Promise<BotAccess>>();
    return async (session) => {
      if (!deps.personas) return ALLOWED;
      let bot: Pick<Session, "scopeId" | "personaId"> | null = session;
      if (!session.personaId && session.botRootId) {
        if (!roots.has(session.botRootId)) roots.set(session.botRootId, deps.sessions.get(session.botRootId));
        bot = await roots.get(session.botRootId)!;
      }
      if (!bot?.personaId) return ALLOWED;
      const key = `${bot.personaId}\n${bot.scopeId}`;
      if (!verdicts.has(key)) verdicts.set(key, verdict(principalId, bot.personaId, bot.scopeId));
      return verdicts.get(key)!;
    };
  }

  return {
    inRoom,
    botAccessFor,
    botAccess: (principalId: string, session: BotGatedSession): Promise<BotAccess> =>
      botAccessFor(principalId)(session),
    liveBotAccess: async (principalId: string, session: BotGatedSession): Promise<boolean> =>
      (await botAccessFor(principalId)(session)).allowed,
  };
}
