import type { DriveChange, DriveCommit, DriveStore } from "../drive/drive-store.ts";
import type { App, AppDeps } from "./app-types.ts";
import type { AppHelpers } from "./app-helpers.ts";
import { parseScopeId, scopeId as scopeOf } from "../types.ts";

export const CONVERSATION_UNAVAILABLE = "Conversation unavailable";

export interface BotDrive {
  list(page: Parameters<DriveStore["list"]>[2]): ReturnType<DriveStore["list"]>;
  history(path: string, page: Parameters<DriveStore["history"]>[3]): ReturnType<DriveStore["history"]>;
  open(path: string, seq?: number): ReturnType<DriveStore["open"]>;
  commit(change: DriveChange): Promise<DriveCommit>;
}

export function createBotRoomMethods(
  deps: AppDeps,
  app: App,
  helpers: AppHelpers,
): Pick<
  App,
  "botReadable" | "botReaders" | "botRoomOpenTo" | "sessionUnavailable" | "standingBotSession" | "botDrive"
> {
  return {
    botReadable: helpers.botAccess.readable,
    botReaders: async (sessionId, principalIds) =>
      helpers.botAccess.readers(principalIds, await deps.sessions.get(sessionId)),
    botRoomOpenTo: async (principalId, threadRef) =>
      helpers.botAccess.opens(principalId, await deps.sessions.getByThread(threadRef)),

    async sessionUnavailable(sessionId, principalId) {
      const unavailable = { reason: "unavailable" as const, message: CONVERSATION_UNAVAILABLE };
      const session = await deps.sessions.getForParticipant(sessionId, principalId);
      if (!session || (await helpers.managedProjectMembership(session.scopeId, principalId)) === false)
        return unavailable;
      const [access] = await helpers.botAccess.verdicts(principalId, [session]);
      if (!access || access.allowed) return unavailable;
      const owners = (await deps.personas!.access(access.personaId))
        .filter((held) => held.role === "owner")
        .map((held) => parseScopeId(held.scopeId));
      if (!owners.length) return unavailable;
      const person = owners.find((held) => held.kind === "personal");
      const name = person && (await deps.directory.get(person.ref))?.displayName;
      return { reason: "bot_access", message: `Request access from ${name ?? "this Bot's owner"}` };
    },

    async standingBotSession(tenant, principalId, { scopeId: requested, personaId, existing }) {
      const personas = deps.personas;
      const persona = await personas?.get(personaId);
      const hold = persona ? await personas?.hold(principalId, personaId) : null;
      if (!personas || !persona || !hold) return null;
      const scopeId = requested ?? scopeOf("personal", principalId);
      if (scopeId !== scopeOf("personal", principalId) && !hold.projectScopeIds.includes(scopeId)) return null;
      const standing = async () => {
        const root = await deps.sessions.standingBotRoot(tenant, scopeId, personaId);
        return { root, row: root && (await app.sessionRow(principalId, root)) };
      };
      const joined = (await standing()).row;
      if (joined || existing) return joined;
      return deps.advisoryLock.withLock(`standing-bot:${scopeId}:${personaId}`, async () => {
        const { root, row } = await standing();
        if (row) return row;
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
        commit: async (change) =>
          (await helpers.mayWriteSession(principalId, session))
            ? drive.commit(tenant, rootId, principalId, change)
            : { ok: false, reason: "read_only" },
      };
    },
  };
}
