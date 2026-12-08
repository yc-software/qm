import type { DirectoryMember } from "../directory/directory-store.ts";
import { canonicalPerson, freshWebThread, ownsWebThread, samePerson } from "../directory/person.ts";
import { isWebThread } from "../sessions/session-store.ts";
import { isSharedChat, membersChangedItem } from "../sessions/shared-chat.ts";
import { personalScope, type Session } from "../types.ts";
import { reportFailureAs } from "../util/errors.ts";
import type { AppHelpers } from "./app-helpers.ts";
import type { App, AppDeps, ChatMembers } from "./app-types.ts";

export function createParticipantMethods(
  deps: AppDeps,
  h: AppHelpers,
): Pick<
  App,
  "sessionParticipants" | "suggestedPeople" | "addSessionParticipants" | "removeSessionParticipant" | "entersSharedChat"
> {
  const invitable = (member: DirectoryMember | undefined): member is DirectoryMember =>
    member?.type === "internal" && deps.identity.isInternal(deps.identity.classify(member.principalId));

  const shareable = (session: Session, principalId: string): boolean =>
    session.surface === "web" &&
    !session.parentSessionId &&
    !session.sideChat &&
    !session.ephemeral &&
    !session.fireAndForget &&
    (isSharedChat(session) ||
      (session.scopeId === personalScope(principalId) && freshWebThread(session.threadRef, principalId)));

  async function membersOf(session: Session, principalId: string): Promise<ChatMembers> {
    const ids = await deps.sessions.participantsOf(session.id);
    const viewOf = await h.memberViews(ids);
    const manages = shareable(session, principalId) && (await h.mayWriteSession(principalId, session));
    const started = (id: string) => ownsWebThread(session.threadRef, id);
    return {
      members: ids
        .map((id) => ({ ...viewOf(id), ...(started(id) ? { owner: true as const } : {}) }))
        .sort(
          (a, b) => Number(b.owner ?? false) - Number(a.owner ?? false) || a.displayName.localeCompare(b.displayName),
        ),
      canAdd: manages,
      canRemove: manages && started(principalId),
    };
  }

  async function announce(session: Session, appended: boolean, left: readonly string[] = []): Promise<void> {
    deps.sessionStateBus.emit({
      threadRef: session.threadRef,
      sessionId: session.id,
      participants: [...(await deps.sessions.participantsOf(session.id)), ...left],
      state: "metadata",
      ...(appended ? { appended } : {}),
      at: Date.now(),
    });
  }

  async function recordMembers(
    session: Session,
    action: "added" | "removed",
    by: string,
    memberIds: readonly string[],
  ): Promise<boolean> {
    if (!memberIds.length) return false;
    return h
      .memberViews([by, ...memberIds])
      .then(async (viewOf) => {
        const named = (id: string) => ({ id: canonicalPerson(id), name: viewOf(id).displayName });
        await deps.sessions.append(
          { sessionId: session.id },
          membersChangedItem(action, named(by), memberIds.map(named)),
        );
        return true;
      })
      .catch(reportFailureAs("shared chat: roster line", false, session.id));
  }

  async function current(sessionId: string, principalId: string) {
    const session = await h.sessionForViewer(sessionId, principalId);
    return { status: "ok" as const, chat: session && (await membersOf(session, principalId)) };
  }

  return {
    async sessionParticipants(sessionId, principalId) {
      const session = await h.sessionForViewer(sessionId, principalId);
      return session && membersOf(session, principalId);
    },

    async suggestedPeople(tenant, principalId, limit) {
      const companions = await deps.sessions.companionsOf(tenant, principalId, Date.now(), limit);
      const known = await h.directoryMembersFor(companions);
      const people = new Map<string, DirectoryMember>();
      const offer = (member: DirectoryMember | undefined): void => {
        if (invitable(member) && !member.isBot && !samePerson(member.principalId, principalId))
          people.set(member.principalId, people.get(member.principalId) ?? member);
      };
      for (const id of companions) offer(known.get(id));
      if (people.size < limit)
        for (const member of await deps.directory.people(tenant, limit + people.size + 1)) offer(member);
      return [...people.values()].slice(0, limit);
    },

    async addSessionParticipants(tenant, sessionId, principalId, memberIds, audience) {
      const session = await h.sessionForViewer(sessionId, principalId);
      if (!session) return { status: "not_found" };
      if (!shareable(session, principalId) || !(await h.mayWriteSession(principalId, session)))
        return { status: "forbidden" };
      const ids = [...new Set(memberIds)];
      const known = await h.directoryMembersFor(ids);
      const invited = ids.flatMap((id) => {
        const member = known.get(id);
        return invitable(member) ? [member] : [];
      });
      if (!invited.length || invited.length !== ids.length) return { status: "invalid_member" };
      const outcome = await deps.sharedChats.rosterLock(session.threadRef, async () => {
        const present = await deps.sessions.participantsOf(session.id);
        const gains = invited
          .filter((member) => !present.some((id) => samePerson(id, member.principalId)))
          .map((member) => ({ principalId: member.principalId, displayName: member.displayName }));
        if (gains.some((gain) => !audience?.includes(gain.principalId)))
          return { status: "confirm_audience" as const, gains };
        const added = gains.map((gain) => gain.principalId);
        await deps.sharedChats.share(tenant, session, added);
        for (const gain of gains)
          h.recordAudit({
            at: Date.now(),
            principalId,
            action: "session.participant.add",
            resource: gain.principalId,
            scopeLabel: session.scopeId,
            detail: session.id,
          });
        return { appended: await recordMembers(session, "added", principalId, added) };
      });
      if (outcome.status) return outcome;
      await announce(session, outcome.appended);
      return current(session.id, principalId);
    },

    async removeSessionParticipant(tenant, sessionId, principalId, memberId) {
      const session = await h.sessionForViewer(sessionId, principalId);
      if (!session) return { status: "not_found" };
      const leaving = samePerson(memberId, principalId);
      if (
        !isSharedChat(session) ||
        ownsWebThread(session.threadRef, memberId) ||
        !(leaving || ownsWebThread(session.threadRef, principalId)) ||
        !(await h.mayWriteSession(principalId, session))
      )
        return { status: "forbidden" };
      const appended = await deps.sharedChats.rosterLock(session.threadRef, async () => {
        const member = (await deps.sessions.participantsOf(session.id)).find((id) => samePerson(id, memberId));
        await deps.sessions.unshareChat(
          tenant,
          (await deps.sharedChats.chatTree(session)).map((inScope) => inScope.id),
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
        return member ? recordMembers(session, "removed", leaving ? member : principalId, [member]) : false;
      });
      await announce(session, appended, [memberId]);
      return current(session.id, principalId);
    },

    async entersSharedChat(threadRef) {
      if (!isWebThread(threadRef)) return false;
      const session = await deps.sessions.getByThread(threadRef);
      return !!session && isSharedChat(session);
    },
  };
}
