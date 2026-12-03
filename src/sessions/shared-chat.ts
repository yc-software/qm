import type { AclStore } from "../acl/acl-store.ts";
import type { FileArtifactStore } from "../files/file-artifact-store.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import type { ManagedGroupDirectory } from "../resolution/scope-membership.ts";
import { conversationScope } from "../resolution/resolution-service.ts";
import type { RunStore } from "../runs/run-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { parseScopeId, scopeId, type Principal, type ScopeId, type Session, type SpawnMeta } from "../types.ts";
import { hashId } from "../util/crypto.ts";
import { attachmentIds } from "./session-share.ts";
import { isWebThread, type SessionStore } from "./session-store.ts";
import { worksBeyondRuns, type SessionWorkReader } from "./session-work.ts";

type Roster = { members: string[]; version: string };

export type ManagedGroups = ManagedGroupDirectory & {
  rostersMany(groupIds: readonly string[]): Promise<Map<string, Roster>>;
};

export function sharedChatScope(threadRef: string): ScopeId {
  return scopeId("group", threadRef);
}

export function sharedChatState(session: Pick<Session, "type" | "scopeId" | "threadRef">): "open" | "pending" | null {
  if (session.type !== "group" || !isWebThread(session.threadRef)) return null;
  if (session.scopeId === sharedChatScope(session.threadRef)) return "open";
  return parseScopeId(session.scopeId).kind === "personal" ? "pending" : null;
}

export function isSharedChatScope(scope: ScopeId): boolean {
  const { kind, ref } = parseScopeId(scope);
  return kind === "group" && isWebThread(ref);
}

export function inSharedChat(session: Pick<Session, "type" | "scopeId">): boolean {
  return (
    isSharedChatScope(session.scopeId) ||
    (session.type === "group" && parseScopeId(session.scopeId).kind === "personal")
  );
}

export function sharedScopeOf(session: Pick<Session, "type" | "scopeId" | "threadRef">): ScopeId | undefined {
  if (sharedChatState(session)) return sharedChatScope(session.threadRef);
  return isSharedChatScope(session.scopeId) ? session.scopeId : undefined;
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
  const { isPrivate: _isPrivate, isMpim: _isMpim, teamIds: _teamIds, ...conversation } = meta.conversation;
  const { isolation: _isolation, ...rest } = meta;
  return {
    ...rest,
    conversation: { ...conversation, kind: "group", channelRef: ref, audience, publishMembers: audience },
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
    | "sessionsByThreadRefs"
    | "participantsOfMany"
    | "rehomeSharedChat"
  >;
  files: Pick<FileArtifactStore, "resolveByIds">;
  acl: Pick<AclStore, "grant">;
  runs: Pick<RunStore, "inFlightForThread">;
  work: SessionWorkReader;
  awaitingApproval(sessionIds: readonly string[]): Promise<Set<string>>;
  advisoryLock: AdvisoryLock;
  member(principalId: string): Principal | null;
}

export function createSharedChats(deps: SharedChatDeps) {
  const rosters = async (refs: readonly string[]): Promise<Map<string, Roster>> => {
    const chats = (await deps.sessions.sessionsByThreadRefs(refs)).filter((chat) => sharedChatState(chat));
    if (!chats.length) return new Map();
    const stored = await deps.sessions.participantsOfMany(chats.map((chat) => chat.id));
    return new Map(
      chats.map((chat) => {
        const members = (stored.get(chat.id) ?? []).filter((id) => deps.member(id) !== null).sort();
        return [chat.threadRef, { members, version: hashId(members) }];
      }),
    );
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

  async function held(tree: readonly Session[], admittedRunId?: string): Promise<"work" | "approval" | undefined> {
    const root = tree[0]!;
    const [ahead, work, awaiting] = await Promise.all([
      admittedRunId ? [] : deps.runs.inFlightForThread(root.threadRef),
      deps.work.of(root.threadRef, root.surface ?? "web"),
      deps.awaitingApproval(tree.map((session) => session.id)),
    ]);
    const privateRun = ahead.some(
      (run) => conversationScope(run.request.conversation, run.request.actor.id) !== sharedChatScope(root.threadRef),
    );
    if (privateRun || worksBeyondRuns(work)) return "work";
    return awaiting.size ? "approval" : undefined;
  }

  return {
    directory,
    rosterLock,
    async open(
      tenant: Tenant,
      sessionId: string,
      admittedRunId?: string,
    ): Promise<"open" | "private" | "work" | "approval"> {
      const chat = await deps.sessions.get(sessionId);
      if (!chat) return "private";
      return rosterLock(chat.threadRef, async () => {
        const outcome = await deps.advisoryLock.withLock("session-tree-admission", moved);
        if (outcome !== "moved") return outcome;
        await shareFiles(tenant, chat);
        return "open";
      });
      async function moved(): Promise<"moved" | "open" | "private" | "work" | "approval"> {
        const root = await deps.sessions.get(sessionId);
        const state = root && sharedChatState(root);
        if (state !== "pending") return state ?? "private";
        const below = (await deps.sessions.descendantsOf([root!.id])).map((descendant) => descendant.id);
        const tree = [root!, ...(below.length ? await deps.sessions.getMany({ ids: below, threadRefs: [] }) : [])];
        const hold = await held(tree, admittedRunId);
        if (hold) return hold;
        const ref = root!.threadRef;
        const current = await roster(ref);
        if (!current) return "private";
        const audience = current.members.flatMap((id) => deps.member(id) ?? []);
        await deps.sessions.rehomeSharedChat(
          tenant,
          root!.id,
          tree.map((session) => session.id),
          sharedChatScope(ref),
          new Map(
            tree.flatMap((session) =>
              session.spawnMeta
                ? [[session.id, sharedSpawnMeta(session.spawnMeta, ref, audience, current.version)] as const]
                : [],
            ),
          ),
        );
        return "moved";
      }
    },
  };
}

export type SharedChats = ReturnType<typeof createSharedChats>;
