import type { App, AppDeps } from "./app-types.ts";
import type { AppHelpers } from "./app-helpers.ts";
import { personKey } from "../directory/person.ts";
import { parseScopeId, scopeId as scopeOf } from "../types.ts";

export const CONVERSATION_UNAVAILABLE = "Conversation unavailable";

export function createBotRoomMethods(
  deps: AppDeps,
  app: App,
  helpers: AppHelpers,
): Pick<App, "botReadable" | "botReaders" | "sessionUnavailable" | "standingBotSession"> {
  return {
    botReadable: helpers.botAccess.readable,
    botReaders: async (sessionId, people) => {
      const session = await deps.sessions.get(sessionId);
      if (!session || session.parentSessionId || session.surface !== "web") return [];
      if (!session.botRootId) return people;
      const participants = await deps.sessions.participantsOf(sessionId);
      if (!participants.length) return [];
      if (people === "everyone") return helpers.botAccess.readers(participants, session);
      const allowed = new Set(people.map(personKey).filter(Boolean));
      const candidates = participants.filter((id) => allowed.has(personKey(id)));
      return candidates.length ? helpers.botAccess.readers(candidates, session) : [];
    },

    async sessionUnavailable(sessionId, principalId) {
      const unavailable = { reason: "unavailable" as const, message: CONVERSATION_UNAVAILABLE };
      const session = await deps.sessions.getForParticipant(sessionId, principalId);
      if (!session || (await helpers.managedGroupMembership(session.scopeId, principalId)) === false)
        return unavailable;
      const [access] = await helpers.botAccess.verdicts(principalId, [session]);
      if (!access || access.allowed || !access.personaId) return unavailable;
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
        return { root, row: root && (await app.sessionRow(tenant, principalId, root)) };
      };
      const joined = (await standing()).row;
      if (joined || existing) return joined;
      return deps.advisoryLock.withLock(`standing-bot:${scopeId}:${personaId}`, async () => {
        const { root, row } = await standing();
        if (row) return row;
        const opened = await app.spawnSession(principalId, {
          scopeId,
          ...(root ? { threadRef: root.threadRef } : { title: persona.name, standingBot: personaId }),
        });
        if (!opened) return null;
        if (!root) await personas.startOnDefaultModel(opened.session, personaId);
        return app.sessionRow(tenant, principalId, opened.session);
      });
    },
  };
}
