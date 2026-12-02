import { freshWebThread, ownsWebThread, samePerson } from "../directory/person.ts";
import { treeSessions } from "../sessions/session-syscalls.ts";
import { isWebThread } from "../sessions/session-store.ts";
import { sharedChatState } from "../sessions/shared-chat.ts";
import { personalScope, type Session } from "../types.ts";
import type { AppHelpers } from "./app-helpers.ts";
import type { App, AppDeps, ChatMembers } from "./app-types.ts";

export function createParticipantMethods(
  deps: AppDeps,
  h: AppHelpers,
): Pick<App, "sessionParticipants" | "addSessionParticipants" | "removeSessionParticipant" | "entersSharedChat"> {
  const shareable = (session: Session, principalId: string): boolean =>
    session.surface === "web" &&
    !session.parentSessionId &&
    !session.sideChat &&
    !session.ephemeral &&
    (sharedChatState(session) !== null ||
      (session.scopeId === personalScope(principalId) && freshWebThread(session.threadRef, principalId)));

  async function membersOf(session: Session, principalId: string): Promise<ChatMembers> {
    const ids = await deps.sessions.participantsOf(session.id);
    const viewOf = await h.memberViews(ids);
    const manages = shareable(session, principalId) && (await h.mayWriteSession(principalId, session));
    const started = (id: string) => ownsWebThread(session.threadRef, id);
    return {
      scopeId: session.scopeId,
      members: ids
        .map((id) => ({ ...viewOf(id), ...(started(id) ? { owner: true as const } : {}) }))
        .sort(
          (a, b) => Number(b.owner ?? false) - Number(a.owner ?? false) || a.displayName.localeCompare(b.displayName),
        ),
      canAdd: manages,
      canRemove: manages && started(principalId),
    };
  }

  async function announce(session: Session, left: readonly string[] = []): Promise<void> {
    deps.sessionStateBus.emit({
      threadRef: session.threadRef,
      sessionId: session.id,
      participants: [...(await deps.sessions.participantsOf(session.id)), ...left],
      state: "metadata",
      at: Date.now(),
    });
  }

  async function current(sessionId: string, principalId: string) {
    const session = await h.sessionForViewer(sessionId, principalId);
    return { status: "ok" as const, chat: session && (await membersOf(session, principalId)) };
  }

  const chatSessions = async (session: Session): Promise<string[]> =>
    sharedChatState(session) === "open"
      ? (await treeSessions(deps.sessions, session)).map((member) => member.id)
      : [session.id];

  return {
    async sessionParticipants(sessionId, principalId) {
      const session = await h.sessionForViewer(sessionId, principalId);
      return session && membersOf(session, principalId);
    },

    async addSessionParticipants(tenant, sessionId, principalId, memberIds, audience) {
      const session = await h.sessionForViewer(sessionId, principalId);
      if (!session) return { status: "not_found" };
      if (!shareable(session, principalId) || !(await h.mayWriteSession(principalId, session)))
        return { status: "forbidden" };
      const ids = [...new Set(memberIds)];
      const known = await deps.directory.getMany(ids);
      const people = await Promise.all(ids.map((id) => known.get(id) ?? h.directoryMember(id)));
      const invited = people.flatMap((member) =>
        member?.type === "internal" && deps.identity.isInternal(deps.identity.classify(member.principalId))
          ? [member]
          : [],
      );
      if (!invited.length || invited.length !== people.length) return { status: "invalid_member" };
      const outcome = await deps.sharedChats.rosterLock(session.threadRef, async () => {
        const present = await deps.sessions.participantsOf(session.id);
        const gains = invited
          .filter((member) => !present.some((id) => samePerson(id, member.principalId)))
          .map((member) => ({ principalId: member.principalId, displayName: member.displayName }));
        if (gains.some((gain) => !audience?.includes(gain.principalId)))
          return { status: "confirm_audience" as const, gains };
        await deps.sessions.shareChat(
          tenant,
          await chatSessions((await deps.sessions.get(session.id)) ?? session),
          gains.map((gain) => gain.principalId),
        );
        for (const gain of gains)
          h.recordAudit({
            at: Date.now(),
            principalId,
            action: "session.participant.add",
            resource: gain.principalId,
            scopeLabel: session.scopeId,
            detail: session.id,
          });
        return null;
      });
      if (outcome) return outcome;
      await deps.sharedChats.open(tenant, session.id);
      await announce(session);
      return current(session.id, principalId);
    },

    async removeSessionParticipant(tenant, sessionId, principalId, memberId) {
      const session = await h.sessionForViewer(sessionId, principalId);
      if (!session) return { status: "not_found" };
      const leaving = samePerson(memberId, principalId);
      if (
        !sharedChatState(session) ||
        ownsWebThread(session.threadRef, memberId) ||
        !(leaving || ownsWebThread(session.threadRef, principalId)) ||
        !(await h.mayWriteSession(principalId, session))
      )
        return { status: "forbidden" };
      await deps.sharedChats.rosterLock(session.threadRef, async () => {
        await deps.sessions.unshareChat(
          tenant,
          await chatSessions((await deps.sessions.get(session.id)) ?? session),
          memberId,
        );
        h.recordAudit({
          at: Date.now(),
          principalId,
          action: "session.participant.remove",
          resource: memberId,
          scopeLabel: session.scopeId,
          detail: session.id,
        });
      });
      await announce(session, [memberId]);
      return current(session.id, principalId);
    },

    async entersSharedChat(tenant, threadRef, principalId) {
      if (!isWebThread(threadRef)) return false;
      const session = await deps.sessions.getByThread(threadRef);
      const state = session && sharedChatState(session);
      if (!state) return false;
      return state === "open" || !ownsWebThread(threadRef, principalId) || deps.sharedChats.open(tenant, session.id);
    },
  };
}
