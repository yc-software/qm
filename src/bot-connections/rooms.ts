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
  personas?: Pick<PersonaService, "get" | "role">;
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
    const [project, members] = projectId
      ? await Promise.all([deps.projects.get(projectId), deps.projects.members(ref)])
      : [];
    return project && members ? { members, holder: project.ownerId, teamName: project.name } : null;
  }

  return {
    async of(rootId: string): Promise<BotRoom | null> {
      const root = await deps.sessions.get(rootId);
      const standing = root?.botRootId === rootId && root.personaId ? root : null;
      const [bot, room] = standing
        ? await Promise.all([deps.personas?.get(standing.personaId!), people(standing)])
        : [];
      if (!root || !bot || !room) return null;
      const [readers, held] = await Promise.all([
        deps.readers(room.members, root),
        deps.personas!.role(room.holder, bot.id),
      ]);
      const owns = held === "owner";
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
