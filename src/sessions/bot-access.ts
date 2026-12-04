import type { PersonaService } from "../personas/persona-service.ts";
import { actsAsScope, scopeId, type Session } from "../types.ts";
import type { SessionStore } from "./session-store.ts";

export type BotRoomMember = Pick<Session, "botRootId">;

export type BotAccess = { allowed: true } | { allowed: false; personaId: string };

export interface BotAccessDeps {
  personas?: Pick<PersonaService, "roles" | "get">;
  sessions: Pick<SessionStore, "getMany">;
}

const ALLOWED: BotAccess = { allowed: true };

export function createBotAccess(deps: BotAccessDeps) {
  async function verdicts(principalId: string, rows: readonly BotRoomMember[]): Promise<BotAccess[]> {
    const personas = deps.personas;
    const rootIds = [...new Set(rows.flatMap((row) => (row.botRootId ? [row.botRootId] : [])))];
    if (!personas || !rootIds.length) return rows.map(() => ALLOWED);
    const [roots, held] = await Promise.all([
      deps.sessions.getMany({ ids: rootIds, threadRefs: [] }),
      personas.roles(principalId),
    ]);
    const lost = new Map<string, string>();
    for (const root of roots) {
      const bot = root.personaId;
      if (!bot || held.has(bot)) continue;
      if (actsAsScope(principalId, scopeId("persona", bot)) || actsAsScope(principalId, root.scopeId)) continue;
      lost.set(root.id, bot);
    }
    const bots = [...new Set(lost.values())];
    const found = await Promise.all(bots.map((bot) => personas.get(bot)));
    const deleted = new Set(bots.filter((_, i) => !found[i]));
    return rows.map((row) => {
      const bot = row.botRootId ? lost.get(row.botRootId) : undefined;
      return bot && !deleted.has(bot) ? { allowed: false, personaId: bot } : ALLOWED;
    });
  }

  return {
    verdicts,
    async readable<S extends BotRoomMember>(principalIds: readonly string[], rows: readonly S[]): Promise<S[]> {
      let kept = [...rows];
      for (const principalId of principalIds) {
        const checked = await verdicts(principalId, kept);
        kept = kept.filter((_, i) => checked[i]!.allowed);
      }
      return kept;
    },
  };
}
