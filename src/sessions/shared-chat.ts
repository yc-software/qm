import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import type { ManagedGroupDirectory } from "../resolution/scope-membership.ts";
import type { RunStore } from "../runs/run-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { parseScopeId, scopeId, type Principal, type ScopeId, type Session, type SpawnMeta } from "../types.ts";
import { hashId } from "../util/crypto.ts";
import { isWebThread, type SessionStore } from "./session-store.ts";
import { treeSessions } from "./session-syscalls.ts";
import { worksBeyondRuns, type SessionWorkReader } from "./session-work.ts";

type Roster = { members: string[]; version: string };

type RosterDirectory = ManagedGroupDirectory & {
  membersMany(groupIds: readonly string[]): Promise<Map<string, string[]>>;
  roster?(groupId: string): Promise<Roster | undefined>;
};

export type ManagedGroups = RosterDirectory & Required<Pick<RosterDirectory, "roster">>;

export function sharedChatScope(threadRef: string): ScopeId {
  return scopeId("group", threadRef);
}

export function sharedChatState(session: Pick<Session, "type" | "scopeId" | "threadRef">): "open" | "pending" | null {
  if (session.type !== "group" || !isWebThread(session.threadRef)) return null;
  if (session.scopeId === sharedChatScope(session.threadRef)) return "open";
  return parseScopeId(session.scopeId).kind === "personal" ? "pending" : null;
}

export function managedGroupsOf(...directories: RosterDirectory[]): ManagedGroups {
  const of = (ref: string) => directories.find((directory) => directory.recognizes(ref));
  return {
    recognizes: (ref) => of(ref) !== undefined,
    membership: async (ref, principalId) => of(ref)?.membership(ref, principalId),
    members: async (ref) => of(ref)?.members(ref),
    version: async (ref) => of(ref)?.version(ref),
    withVersion: async (ref, version, fn) => of(ref)?.withVersion(ref, version, fn),
    slackChannel: async (ref) => of(ref)?.slackChannel?.(ref),
    async roster(ref) {
      const directory = of(ref);
      if (directory?.roster) return directory.roster(ref);
      const [members, version] = await Promise.all([directory?.members(ref), directory?.version(ref)]);
      return members && version ? { members, version } : undefined;
    },
    async membersMany(refs) {
      const found = await Promise.all(
        directories.map((directory) => directory.membersMany(refs.filter((ref) => of(ref) === directory))),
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
    "get" | "childrenOf" | "sessionsByThreadRefs" | "participantsOfMany" | "rehomeSharedChat"
  >;
  runs: Pick<RunStore, "inFlightForThread">;
  work: SessionWorkReader;
  awaitingApproval(sessionIds: readonly string[]): Promise<Set<string>>;
  advisoryLock: AdvisoryLock;
  member(principalId: string): Principal | null;
}

export function createSharedChats(deps: SharedChatDeps) {
  const rosters = async (refs: readonly string[]): Promise<Map<string, string[]>> => {
    const chats = (await deps.sessions.sessionsByThreadRefs(refs)).filter((chat) => sharedChatState(chat));
    if (!chats.length) return new Map();
    const stored = await deps.sessions.participantsOfMany(chats.map((chat) => chat.id));
    return new Map(
      chats.map((chat) => [
        chat.threadRef,
        (stored.get(chat.id) ?? []).filter((id) => deps.member(id) !== null).sort(),
      ]),
    );
  };
  const members = async (ref: string) => (await rosters([ref])).get(ref);
  const roster = async (ref: string) => {
    const current = await members(ref);
    return current && { members: current, version: hashId(current) };
  };
  const version = async (ref: string) => (await roster(ref))?.version;
  const rosterLock = <T>(ref: string, fn: () => Promise<T>) => deps.advisoryLock.withLock(`chat-roster:${ref}`, fn);

  const directory: ManagedGroups = {
    recognizes: isWebThread,
    members,
    roster,
    membersMany: rosters,
    membership: async (ref, principalId) => (await members(ref))?.includes(principalId),
    version,
    withVersion: (ref, expected, fn) =>
      rosterLock(ref, async () => (expected && (await version(ref)) === expected ? fn() : undefined)),
  };

  async function settled(tree: readonly Session[], admittedRunId?: string): Promise<boolean> {
    const root = tree[0]!;
    const [own, work, awaiting] = await Promise.all([
      deps.runs.inFlightForThread(root.threadRef),
      deps.work.of(root.threadRef, root.surface ?? "web"),
      deps.awaitingApproval(tree.map((session) => session.id)),
    ]);
    return own.every((run) => run.id === admittedRunId) && !worksBeyondRuns(work) && !awaiting.size;
  }

  return {
    directory,
    rosterLock,
    open: (tenant: Tenant, sessionId: string, admittedRunId?: string): Promise<boolean> =>
      deps.advisoryLock.withLock("session-tree-admission", async () => {
        const root = await deps.sessions.get(sessionId);
        const state = root && sharedChatState(root);
        if (state !== "pending") return state === "open";
        const tree = await treeSessions(deps.sessions, root!);
        if (!(await settled(tree, admittedRunId))) return false;
        const ref = root!.threadRef;
        const ids = (await members(ref)) ?? [];
        const audience = ids.flatMap((id) => deps.member(id) ?? []);
        await deps.sessions.rehomeSharedChat(
          tenant,
          root!.id,
          tree.map((session) => session.id),
          sharedChatScope(ref),
          new Map(
            tree.flatMap((session) =>
              session.spawnMeta
                ? [[session.id, sharedSpawnMeta(session.spawnMeta, ref, audience, hashId(ids))] as const]
                : [],
            ),
          ),
        );
        return true;
      }),
  };
}

export type SharedChats = ReturnType<typeof createSharedChats>;
