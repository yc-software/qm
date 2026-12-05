import { createHash } from "node:crypto";
import { canonicalPerson, samePerson } from "../directory/person.ts";
import type { PersonaService } from "../personas/persona-service.ts";
import { projectIdFromGroupRef, type ProjectStore } from "../projects/project-store.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { parseScopeId, type Session } from "../types.ts";

export interface BotRoom {
  root: Session;
  botId: string;
  botName: string;
  teamName: string | null;
  readers: string[];
  audienceHash: string;
  ownerId: string | null;
}

export interface BotRoomDeps {
  sessions: Pick<SessionStore, "get">;
  personas?: Pick<PersonaService, "get" | "access">;
  projects: Pick<ProjectStore, "get" | "members">;
  readers(principalIds: readonly string[], root: Session): Promise<string[]>;
  isActive(principalId: string): boolean;
}

export type BotRooms = ReturnType<typeof createBotRooms>;

const audienceHashOf = (readers: readonly string[]): string =>
  createHash("sha256")
    .update([...new Set(readers.map(canonicalPerson))].sort().join("\n"))
    .digest("hex");

export function createBotRooms(deps: BotRoomDeps) {
  async function people(root: Session): Promise<{ members: string[]; holder: string; teamName: string | null } | null> {
    const { kind, ref } = parseScopeId(root.scopeId);
    if (kind === "personal") return { members: deps.isActive(ref) ? [ref] : [], holder: ref, teamName: null };
    const projectId = kind === "group" ? projectIdFromGroupRef(ref) : null;
    const project = projectId ? await deps.projects.get(projectId) : null;
    const members = project ? await deps.projects.members(ref) : undefined;
    return project && members ? { members, holder: project.ownerId, teamName: project.name } : null;
  }

  return {
    async of(rootId: string): Promise<BotRoom | null> {
      const root = await deps.sessions.get(rootId);
      const bot = root?.botRootId === rootId && root.personaId ? await deps.personas?.get(root.personaId) : null;
      const room = root && bot ? await people(root) : null;
      if (!root || !bot || !room) return null;
      const readers = await deps.readers(room.members, root);
      const owns = (await deps.personas!.access(bot.id)).some((grant) => {
        const held = parseScopeId(grant.scopeId);
        return grant.role === "owner" && held.kind === "personal" && samePerson(held.ref, room.holder);
      });
      return {
        root,
        botId: bot.id,
        botName: bot.name,
        teamName: room.teamName,
        readers,
        audienceHash: audienceHashOf(readers),
        ownerId: owns && readers.some((reader) => samePerson(reader, room.holder)) ? room.holder : null,
      };
    },
  };
}

export const peopleCount = (count: number): string => (count === 1 ? "1 person" : `${count} people`);

export const audienceLabel = (room: Pick<BotRoom, "teamName" | "readers">): string =>
  room.teamName ? `${room.teamName} (${peopleCount(room.readers.length)})` : "Its owner";

export const ownsRoom = (room: BotRoom, principalId: string): boolean => samePerson(room.ownerId, principalId);
