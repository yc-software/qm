import type { PersonaService } from "../personas/persona-service.ts";
import { actsAsScope, scopeId, type Session } from "../types.ts";
import type { SessionStore } from "./session-store.ts";

export type BotRoomMember = Pick<Session, "botRootId">;

export type BotAccess = { allowed: true } | { allowed: false; personaId: string };

export interface BotAccessDeps {
  personas?: Pick<PersonaService, "held" | "getMany">;
  sessions: Pick<SessionStore, "getMany">;
}

export function createBotAccess(deps: BotAccessDeps) {
  async function closedRooms(
    principalIds: readonly string[],
    rows: readonly BotRoomMember[],
  ): Promise<Array<Map<string, string>>> {
    const personas = deps.personas;
    const rootIds = [...new Set(rows.flatMap((row) => (row.botRootId ? [row.botRootId] : [])))];
    if (!personas || !rootIds.length) return principalIds.map(() => new Map());
    const roots = await deps.sessions.getMany({ ids: rootIds, threadRefs: [] });
    const rooted = [...new Set(roots.flatMap((root) => (root.personaId ? [root.personaId] : [])))];
    if (!rooted.length) return principalIds.map(() => new Map());
    const held = await personas.held(principalIds, rooted);
    const unheld = principalIds.map((principalId, i) =>
      roots.flatMap((root): Array<[string, string]> => {
        const bot = root.personaId;
        if (!bot || held[i]!.has(bot)) return [];
        if (actsAsScope(principalId, scopeId("persona", bot)) || actsAsScope(principalId, root.scopeId)) return [];
        return [[root.id, bot]];
      }),
    );
    const bots = [...new Set(unheld.flat().map(([, bot]) => bot))];
    const live = new Set(bots.length ? (await personas.getMany(bots)).map((bot) => bot.id) : []);
    return unheld.map((rooms) => new Map(rooms.filter(([, bot]) => live.has(bot))));
  }

  return {
    async verdicts(principalId: string, rows: readonly BotRoomMember[]): Promise<BotAccess[]> {
      const [closed] = await closedRooms([principalId], rows);
      return rows.map((row) => {
        const bot = row.botRootId ? closed!.get(row.botRootId) : undefined;
        return bot ? { allowed: false, personaId: bot } : { allowed: true };
      });
    },
    async readable<S extends BotRoomMember>(principalIds: readonly string[], rows: readonly S[]): Promise<S[]> {
      const closed = await closedRooms(principalIds, rows);
      return rows.filter((row) => !row.botRootId || closed.every((rooms) => !rooms.has(row.botRootId!)));
    },
  };
}
