import type { PersonaService } from "../personas/persona-service.ts";
import { actsAsScope, scopeId, type Session } from "../types.ts";
import type { SessionStore } from "./session-store.ts";

export type BotRoomMember = Pick<Session, "botRootId">;

export type BotAccess = { allowed: true } | { allowed: false; personaId: string };

export interface BotAccessDeps {
  personas?: Pick<PersonaService, "held">;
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
    return principalIds.map(
      (principalId, i) =>
        new Map(
          roots.flatMap((root): Array<[string, string]> => {
            const bot = root.personaId;
            if (!bot || held[i]!.has(bot)) return [];
            if (actsAsScope(principalId, scopeId("persona", bot)) || actsAsScope(principalId, root.scopeId)) return [];
            return [[root.id, bot]];
          }),
        ),
    );
  }

  async function opensMany(
    pairs: ReadonlyArray<{ principalId: string; row: BotRoomMember | null }>,
  ): Promise<boolean[]> {
    const people = [...new Set(pairs.map((pair) => pair.principalId))];
    const closed = await closedRooms(
      people,
      pairs.flatMap((pair) => (pair.row ? [pair.row] : [])),
    );
    return pairs.map(
      ({ principalId, row }) => !row?.botRootId || !closed[people.indexOf(principalId)]!.has(row.botRootId),
    );
  }

  return {
    async verdicts(principalId: string, rows: readonly BotRoomMember[]): Promise<BotAccess[]> {
      const [closed] = await closedRooms([principalId], rows);
      return rows.map((row) => {
        const bot = row.botRootId ? closed!.get(row.botRootId) : undefined;
        return bot ? { allowed: false, personaId: bot } : { allowed: true };
      });
    },
    async opens(principalId: string, row: BotRoomMember | null): Promise<boolean> {
      return (await opensMany([{ principalId, row }]))[0]!;
    },
    opensMany,
    async readers(principalIds: readonly string[], row: BotRoomMember | null): Promise<string[]> {
      const closed = row?.botRootId ? await closedRooms(principalIds, [row]) : [];
      return principalIds.filter((_, i) => !closed[i]?.has(row!.botRootId!));
    },
    async readable<S extends BotRoomMember>(principalIds: readonly string[], rows: readonly S[]): Promise<S[]> {
      const closed = await closedRooms(principalIds, rows);
      return rows.filter((row) => !row.botRootId || closed.every((rooms) => !rooms.has(row.botRootId!)));
    },
  };
}
