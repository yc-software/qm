import type { Principal, TurnRequest } from "../types.ts";
import { isSystemActor, scopeId } from "../types.ts";
import { orgId as orgIdOf } from "../config.ts";
import { ownsWebThread } from "../directory/person.ts";
import { rosterAdmits, rosterAudience } from "../resolution/scope-membership.ts";
import { conversationScope } from "../resolution/resolution-service.ts";
import { isSubagentThreadRef } from "../sessions/session-syscalls.ts";
import { isWebThread } from "../sessions/session-store.ts";
import { isSharedChatScope, sharedChatScope, sharedChatState } from "../sessions/shared-chat.ts";
import { isProjectGroupRef, projectIdFromGroupRef } from "../projects/project-store.ts";
import type { AppDeps } from "./app-types.ts";
import type { AppHelpers } from "./app-helpers.ts";

interface RosterAccess {
  audience: Principal[];
  name?: string;
  version: string;
  memberIds: string[];
}

export type WriteAccess = { ok: true; roster?: RosterAccess } | { ok: false; reason: string };

const NOT_A_MEMBER: WriteAccess = { ok: false, reason: "you're not a member of that context" };

async function rosterAccess(deps: AppDeps, ref: string, actor: Principal): Promise<WriteAccess> {
  const id = projectIdFromGroupRef(ref);
  const project = id ? await deps.projects?.get(id) : null;
  if (
    isProjectGroupRef(ref) &&
    (!project || project.orgId !== orgIdOf() || !deps.identity.isInternal(deps.identity.classify(project.ownerId)))
  )
    return NOT_A_MEMBER;
  const roster = await deps.managedGroups.roster(ref);
  const memberIds = (roster?.members ?? []).filter((memberId) =>
    deps.identity.isInternal(deps.identity.classify(memberId)),
  );
  if (!roster || !rosterAdmits(memberIds, actor.id, scopeId("group", ref))) return NOT_A_MEMBER;
  const version = roster.version;
  const audience = await rosterAudience(deps, memberIds, actor);
  return { ok: true, roster: { audience, ...(project ? { name: project.name } : {}), version, memberIds } };
}

export async function conversationWriteAccess(
  deps: AppDeps,
  h: AppHelpers,
  req: TurnRequest,
  actor: Principal,
  replay = false,
): Promise<WriteAccess> {
  const ref = req.conversation.channelRef;
  let access: WriteAccess = { ok: true };
  if (req.conversation.kind === "group" && ref && deps.managedGroups.recognizes(ref)) {
    access = await rosterAccess(deps, ref, actor);
  } else if (
    req.conversation.kind !== "dm" &&
    (req.surface === "web" || (replay && !isSystemActor(actor.id) && req.surfaceOrigin?.audience !== "external"))
  ) {
    if (!ref) return NOT_A_MEMBER;
    const checkScope =
      req.surface === "web" ||
      req.conversation.kind === "group" ||
      req.conversation.isPrivate === true ||
      (req.conversation.kind === "channel" &&
        (await deps.directory.channelPrivacy?.(ref).catch(() => undefined)) === true) ||
      (await deps.directory.channelMembership(ref, actor.id)) === false;
    if (checkScope && !(await h.mayUseSharedScope(req.conversation.kind, ref, actor))) return NOT_A_MEMBER;
  }
  if (!access.ok) return access;
  const claimed = conversationScope(req.conversation, actor.id);
  if (isSubagentThreadRef(req.conversation.threadRef)) {
    const target = await deps.sessions.getByThread(req.conversation.threadRef);
    if (
      !target?.spawnMeta ||
      target.scopeId !== claimed ||
      !(await deps.sessions.getForParticipant(target.id, actor.id)) ||
      !(await h.principalCanWriteScope(actor.id, target.scopeId))
    )
      return { ok: false, reason: "you cannot continue that subagent session" };
  }
  if (req.surface !== "web") return access;
  const threadRef = req.conversation.threadRef;
  const elsewhere = { ok: false as const, reason: "that conversation lives in a different context" };
  if (isSharedChatScope(claimed) && isWebThread(threadRef) && claimed !== sharedChatScope(threadRef)) return elsewhere;
  const existing = await deps.sessions.getByThread(threadRef);
  if (existing) {
    const state = sharedChatState(existing);
    const entering =
      state === "pending" ? claimed === sharedChatScope(threadRef) : state === "open" && req.conversation.kind === "dm";
    if (existing.scopeId !== claimed && !entering) return elsewhere;
    if (!(await h.mayWriteSession(actor.id, existing)))
      return { ok: false, reason: "you can't continue that conversation from the web" };
  } else if (threadRef.startsWith("web:") && !ownsWebThread(threadRef, actor.id)) {
    return { ok: false, reason: "you can only start a new conversation on your own thread" };
  }
  return access;
}
