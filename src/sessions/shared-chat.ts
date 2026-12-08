import { isSharedChatScope } from "../../plugins/chassis/src/shared-chat-scope.ts";
import type { AclStore } from "../acl/acl-store.ts";
import type { FileArtifactStore } from "../files/file-artifact-store.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import type { ManagedGroupDirectory } from "../resolution/scope-membership.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { RunStore } from "../runs/run-store.ts";
import type { Tenant } from "../tenants/context.ts";
import {
  parseScopeId,
  scopeId,
  type PendingApprovalRecord,
  type Principal,
  type ScopeId,
  type Session,
  type SpawnMeta,
} from "../types.ts";
import { hashId } from "../util/crypto.ts";
import type { NewItem } from "./items.ts";
import { attachmentIds } from "./session-share.ts";
import { isWebThread, type SessionStore } from "./session-store.ts";

type Roster = { members: string[]; version: string };

export type ManagedGroups = ManagedGroupDirectory & {
  rostersMany(groupIds: readonly string[]): Promise<Map<string, Roster>>;
};

export function sharedChatScope(threadRef: string): ScopeId {
  return scopeId("group", threadRef);
}

export function isSharedChat(session: Pick<Session, "type" | "scopeId" | "threadRef">): boolean {
  return (
    session.type === "group" && isWebThread(session.threadRef) && session.scopeId === sharedChatScope(session.threadRef)
  );
}

export { isSharedChatScope };

type NamedPerson = { id: string; name: string };

export function membersChangedItem(
  action: "added" | "removed",
  by: NamedPerson,
  members: readonly NamedPerson[],
): NewItem<"Wake"> {
  return { kind: "Wake", wakeCause: "system", body: { kind: "members_changed", action, by, members: [...members] } };
}

function sharedConversation<C extends { isPrivate?: boolean; isMpim?: boolean; teamIds?: string[] }, A>(
  conversation: C,
  ref: string,
  audience: A[],
) {
  const { isPrivate: _isPrivate, isMpim: _isMpim, teamIds: _teamIds, ...rest } = conversation;
  return { ...rest, kind: "group" as const, channelRef: ref, audience, publishMembers: audience };
}

export function sharedChatRequest(
  ref: string,
  threadRef: string,
  roster: Roster,
  audience: Principal[],
  conversation: Partial<SpawnMeta["conversation"]> = {},
) {
  return {
    conversation: { ...sharedConversation(conversation, ref, audience), threadRef },
    sessionParticipantIds: roster.members,
    scopeVersion: roster.version,
  };
}

export function managedGroupsOf(...directories: ManagedGroups[]): ManagedGroups {
  const of = (ref: string) => directories.find((directory) => directory.recognizes(ref));
  return {
    recognizes: (ref) => of(ref) !== undefined,
    membership: async (ref, principalId) => of(ref)?.membership(ref, principalId),
    members: async (ref) => of(ref)?.members(ref),
    version: async (ref) => of(ref)?.version(ref),
    withVersion: async (ref, version, fn) => of(ref)?.withVersion(ref, version, fn),
    slackChannel: async (ref) => of(ref)?.slackChannel?.(ref),
    roster: async (ref) => of(ref)?.roster(ref),
    async rostersMany(refs) {
      const found = await Promise.all(
        directories.map((directory) => directory.rostersMany(refs.filter((ref) => of(ref) === directory))),
      );
      return new Map(found.flatMap((rosters) => [...rosters]));
    },
  };
}

function sharedSpawnMeta(meta: SpawnMeta, ref: string, audience: Principal[], version: string): SpawnMeta {
  const { isolation: _isolation, ...rest } = meta;
  return {
    ...rest,
    conversation: sharedConversation(meta.conversation, ref, audience),
    sessionParticipantIds: audience.map((member) => member.id),
    scopeVersion: version,
  };
}

export interface SharedChatDeps {
  sessions: Pick<
    SessionStore,
    | "get"
    | "getMany"
    | "getItems"
    | "descendantsOf"
    | "listByScope"
    | "sessionsByThreadRefs"
    | "participantsOfMany"
    | "shareChat"
  >;
  files: Pick<FileArtifactStore, "resolveByIds">;
  acl: Pick<AclStore, "grant">;
  runs: Pick<RunStore, "rehomeInFlight">;
  approvals: Pick<DurableMap<PendingApprovalRecord>, "selectEntries" | "mutateMany">;
  advisoryLock: AdvisoryLock;
  member(principalId: string): Principal | null;
}

export function createSharedChats(deps: SharedChatDeps) {
  const rosters = async (refs: readonly string[]): Promise<Map<string, Roster>> => {
    const chats = (await deps.sessions.sessionsByThreadRefs(refs)).filter(isSharedChat);
    if (!chats.length) return new Map();
    const stored = await deps.sessions.participantsOfMany(chats.map((chat) => chat.id));
    return new Map(chats.map((chat) => [chat.threadRef, rosterOf(stored.get(chat.id) ?? [])]));
  };
  const rosterOf = (ids: Iterable<string>): Roster => {
    const members = [...new Set(ids)].filter((id) => deps.member(id) !== null).sort();
    return { members, version: hashId(members) };
  };
  const roster = async (ref: string) => (await rosters([ref])).get(ref);
  const members = async (ref: string) => (await roster(ref))?.members;
  const version = async (ref: string) => (await roster(ref))?.version;
  const rosterLock = <T>(ref: string, fn: () => Promise<T>) => deps.advisoryLock.withLock(`chat-roster:${ref}`, fn);

  const directory: ManagedGroups = {
    recognizes: isWebThread,
    members,
    roster,
    rostersMany: rosters,
    membership: async (ref, principalId) => (await members(ref))?.includes(principalId),
    version,
    withVersion: (ref, expected, fn) =>
      rosterLock(ref, async () => (expected && (await version(ref)) === expected ? fn() : undefined)),
  };

  async function shareFiles(tenant: Tenant, chat: Session): Promise<void> {
    const items = await deps.sessions.getItems(chat.id);
    const ids = new Set(
      items.flatMap((item) => [...attachmentIds(item.body.attachments), ...attachmentIds(item.body.files)]),
    );
    if (!ids.size) return;
    const owner = parseScopeId(chat.scopeId).ref;
    const files = await deps.files.resolveByIds([...ids].map((id) => ({ id, ownerScopeId: chat.scopeId })));
    await deps.acl.grant(
      tenant,
      files.map((file) => ({
        ownerScopeId: file.ownerScopeId,
        ref: file.id,
        granteeScopeId: sharedChatScope(chat.threadRef),
        permission: "read" as const,
        grantedBy: owner,
      })),
    );
  }

  async function chatTree(root: Session): Promise<Session[]> {
    if (isSharedChat(root)) return deps.sessions.listByScope(root.scopeId);
    const below = (await deps.sessions.descendantsOf([root.id])).map((descendant) => descendant.id);
    return [root, ...(below.length ? await deps.sessions.getMany({ ids: below, threadRefs: [] }) : [])];
  }

  return {
    directory,
    rosterLock,
    chatTree,
    async share(tenant: Tenant, chat: Session, memberIds: readonly string[]): Promise<void> {
      const root = (await deps.sessions.get(chat.id)) ?? chat;
      const moving = !isSharedChat(root);
      if (moving) await shareFiles(tenant, root);
      await deps.advisoryLock.withLock("session-tree-admission", async () => {
        const tree = await chatTree(root);
        const ref = root.threadRef;
        const present = (await deps.sessions.participantsOfMany([root.id])).get(root.id) ?? [];
        const next = rosterOf([...present, ...memberIds]);
        const audience = next.members.flatMap((id) => deps.member(id) ?? []);
        const metas = new Map(
          tree.flatMap((session) =>
            moving && session.spawnMeta
              ? [[session.id, sharedSpawnMeta(session.spawnMeta, ref, audience, next.version)] as const]
              : [],
          ),
        );
        await deps.sessions.shareChat(
          tenant,
          moving ? root.id : null,
          tree.map((session) => session.id),
          memberIds,
          sharedChatScope(ref),
          metas,
        );
        if (!moving) return;
        await deps.runs.rehomeInFlight(
          tenant,
          new Map(
            tree.map((session) => [
              session.threadRef,
              sharedChatRequest(
                ref,
                session.threadRef,
                next,
                audience,
                session.id === root.id ? undefined : metas.get(session.id)?.conversation,
              ),
            ]),
          ),
        );
        const members = next.members.map((externalId) => ({ externalId }));
        const pending = await deps.approvals.selectEntries({
          where: { field: "sessionId", anyOfFold: tree.map((session) => session.id) },
        });
        await deps.approvals.mutateMany(
          pending.map(([id]) => ({
            id,
            apply: (record) => {
              if (!record?.request) return record;
              const conversation = sharedConversation(record.request.conversation, ref, members);
              return { ...record, request: { ...record.request, conversation, scopeVersion: next.version } };
            },
          })),
        );
      });
    },
  };
}

export type SharedChats = ReturnType<typeof createSharedChats>;
