import type { DriveChange, DriveCommit, DriveStore } from "../drive/drive-store.ts";
import type { App, AppDeps } from "./app-types.ts";
import type { AppHelpers } from "./app-helpers.ts";
import { projectIdFromGroupRef } from "../projects/project-store.ts";
import { parseScopeId, personalScope, type ScopeId } from "../types.ts";

export const CONVERSATION_UNAVAILABLE = "Conversation unavailable";

export interface BotDrive {
  list(page: Parameters<DriveStore["list"]>[2]): ReturnType<DriveStore["list"]>;
  history(path: string, page: Parameters<DriveStore["history"]>[3]): ReturnType<DriveStore["history"]>;
  open(path: string, seq?: number): ReturnType<DriveStore["open"]>;
  commit(changes: readonly DriveChange[]): Promise<DriveCommit>;
}

export function createBotRoomMethods(
  deps: AppDeps,
  app: App,
  helpers: AppHelpers,
): Pick<App, "liveBotAccess" | "sessionUnavailable" | "standingBotSession" | "botDrive"> {
  async function homeRoom(principalId: string, personaId: string): Promise<ScopeId> {
    const teams = (await deps.personas!.access(personaId))
      .map((held) => held.scopeId)
      .filter((held) => {
        const { kind, ref } = parseScopeId(held);
        return kind === "group" && projectIdFromGroupRef(ref) !== null;
      })
      .sort();
    for (const team of teams) if (await helpers.botAccess.inRoom(principalId, team)) return team;
    return personalScope(principalId);
  }

  return {
    liveBotAccess: helpers.botAccess.liveBotAccess,

    async sessionUnavailable(sessionId, principalId) {
      const session = await deps.sessions.getForParticipant(sessionId, principalId);
      const access = session ? await helpers.botAccess.botAccess(principalId, session) : undefined;
      const ownerId = access && !access.allowed ? access.ownerId : undefined;
      if (!ownerId) return { reason: "unavailable", message: CONVERSATION_UNAVAILABLE };
      const owner = (await deps.directory.get(ownerId))?.displayName;
      return { reason: "bot_access", message: `Request access from ${owner ?? "this Bot's owner"}` };
    },

    async standingBotSession(tenant, principalId, { scopeId: requested, personaId }) {
      const personas = deps.personas;
      const persona = await personas?.get(personaId);
      if (!personas || !persona) return null;
      const scopeId = requested ?? (await homeRoom(principalId, personaId));
      if (!(await personas.role(principalId, personaId, scopeId))) return null;
      return deps.advisoryLock.withLock(`standing-bot:${scopeId}:${personaId}`, async () => {
        const root = await deps.sessions.standingBotRoot(tenant, scopeId, personaId);
        if (root && (await helpers.sessionForViewer(root.id, principalId))) return app.sessionRow(principalId, root);
        const opened = await app.spawnSession(principalId, {
          scopeId,
          ...(root ? { threadRef: root.threadRef } : { title: persona.name }),
        });
        if (!opened) return null;
        if (!root) {
          await deps.sessions.claimBotRoot(tenant, opened.session.id, personaId);
          await personas.startOnDefaultModel(opened.session, personaId);
        }
        return app.sessionRow(principalId, opened.session);
      });
    },

    async botDrive(tenant, principalId, sessionId) {
      const drive = deps.drive;
      const session = drive ? await helpers.sessionForViewer(sessionId, principalId) : null;
      const rootId = session?.botRootId;
      if (!drive || !rootId) return null;
      return {
        list: (page) => drive.list(tenant, rootId, page),
        history: (path, page) => drive.history(tenant, rootId, path, page),
        open: (path, seq) => drive.open(tenant, rootId, path, seq),
        commit: (changes) => drive.commit(tenant, rootId, principalId, changes),
      };
    },
  };
}
