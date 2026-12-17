import { recordAuditInBinding, type AuditEvent } from "../audit/audit-log.ts";
import { recordErrorInBinding, type ErrorEvent } from "../admin/error-log.ts";
import { type Tenant, ambientTenant } from "../tenants/context.ts";
import { declinedByReply, executesOnApprove, visibleCall } from "../core/orchestrator/approvals.ts";
import { replayableRequest } from "../core/orchestrator/turn-helpers.ts";
import { isSubagentThreadRef } from "../sessions/session-syscalls.ts";
import type {
  PendingApproval,
  PendingApprovalRecord,
  Grant,
  Permission,
  Principal,
  ScopeId,
  Session,
  TurnRequest,
  TurnResult,
} from "../types.ts";
import { orgId as orgIdOf } from "../config.ts";
import {
  actsAsScope,
  isManageableCreationScope,
  isSystemActor,
  parseScopeId,
  scopeId,
  personalScope,
} from "../types.ts";
import { type ListOwnedOptions } from "../files/file-artifact-store.ts";
import { isTerminal, RUN_WAIT_FALLBACK_MS, type Run, type SessionWatch } from "../runs/run-store.ts";
import type {
  RunSignal,
  SignalLookupRef,
  SignalOutcome,
  SignalReplayOutcome,
  SteerResult,
} from "../runs/run-signal-store.ts";
import { deployRef, encodeRef, parseRef, skillRef, type ResourceKind } from "../acl/resource-ref.ts";
import type { Skill } from "../skills/skill-store.ts";
import {
  hydrateCapabilityMembers,
  scopeAuthorizationClaims,
  type CapabilityClaims,
  type ScopeAuthorizationClaims,
} from "../auth/capability-token.ts";
import { selfReadAudience } from "../auth/self-read-audience.ts";
import { isSharedRoomSession, sessionVisibleTo } from "../sessions/session-rows.ts";
import { filterSessionsByParticipants } from "../sessions/session-participants.ts";
import type { SessionSearchRoom } from "../sessions/session-store.ts";
import { subagentTitle } from "../sessions/session-work.ts";
import { UNLISTED_SESSION_SURFACES } from "../../plugins/chassis/src/session-surfaces.ts";
import {
  createCanReadScope,
  createCanManageScope,
  createCanWriteScope,
  createCurrentScopeMembers,
  createIsCurrentSharedScopeMember,
  createManagesArtifactHome,
  createMembershipControlsScope,
  scopeMembershipSnapshot,
  type ScopeMembershipDeps,
} from "../resolution/scope-membership.ts";
import { hasAllPeople, personKey, samePerson } from "../directory/person.ts";
import type { DirectoryMember } from "../directory/directory-store.ts";
import { actorAssertionActive } from "../identity/identity-service.ts";
import type { PublishedApp } from "../deploy/deploy-store.ts";
import { errMessage, reportFailureAs, swallow, swallowAs } from "../util/errors.ts";
import { adminSessionUrl } from "../util/admin-links.ts";
import { isSessionTurn, sessionTurnOrigin, withMessageId } from "../core/turn-origin.ts";
import { entitledScopes, isOwnScopeBotWork, loadsScopeContext } from "../resolution/context-filter.ts";
import {
  openGroupViaSurface,
  resolveReachTarget,
  type ReachOpts,
  type ReachResolution,
  type ReachTarget,
  type ReachDirectory,
} from "../reach/reach.ts";
import { createSurfaceContextPuller } from "./surface-context-puller.ts";
import { isSharedChatScope } from "../sessions/shared-chat.ts";
import { authorPublishesSkill } from "./artifact-share.ts";

import type { ParticipantScope } from "../sessions/session-store.ts";
import type { App, AppDeps, ContextSummary, FileListPage, SessionViewer } from "./app-types.ts";
import { toFileItem } from "./app-types.ts";
import { SLACK } from "../surfaces/registry.ts";
import { personLabel } from "../identity/person-names.ts";
import type { PersonaRole } from "../personas/persona-schema.ts";

type AppAccess = Pick<PublishedApp, "id" | "ownerScopeId" | "createdBy" | "createdInScope">;

function once<T>(decided: Map<string, Promise<T>>, key: string, decide: () => Promise<T>): Promise<T> {
  if (!decided.has(key)) decided.set(key, decide());
  return decided.get(key)!;
}

export function createAppHelpers(deps: AppDeps, app: App) {
  const adminBase = deps.chatWebUrl?.replace(/\/$/, "");
  const adminLink = (sessionId: string): string | undefined =>
    adminBase ? adminSessionUrl(adminBase, sessionId) : undefined;

  const surfaceContext = createSurfaceContextPuller(app);
  const directoryRefresher = createSurfaceContextPuller(app, { waitMs: 4_000 });

  async function refreshSurfaceDirectory(): Promise<void> {
    await directoryRefresher.pull("slack", { syncDirectory: true, count: 1 });
  }
  const reachDir: ReachDirectory = {
    resolveRecipient: (q) => deps.directory.resolve(q),
    resolveChannel: (q) => deps.directory.resolveChannel(q),
    channelMember: (c, p) => deps.directory.channelMember(c, p),
    resolveGroup: (parts) => deps.directory.resolveGroupByParticipants(parts, SLACK),
    groupMember: (g, p) => deps.directory.groupMember(g, p),
    directoryMember: (p) => deps.directory.get(p),
    openGroup: (parts) => openGroupViaSurface((query) => surfaceContext.pull(SLACK, query), parts),
    registerGroup: (g, parts) => deps.directory.upsertGroup(g, parts, SLACK),
  };
  const resolveReachTargetFor = (
    target: ReachTarget,
    authorityId: string,
    opts?: ReachOpts,
  ): Promise<ReachResolution> => resolveReachTarget(reachDir, target, authorityId, opts);

  async function withAdminLink(result: TurnResult): Promise<TurnResult> {
    if (!result.sessionId) return result;
    const byThread = await deps.sessions.getByThread(result.sessionId);
    let sessionId: string | undefined;
    if (byThread) sessionId = byThread.id;
    else if (await deps.sessions.get(result.sessionId)) sessionId = result.sessionId;
    if (!sessionId) return { ...result, sessionId: undefined };
    const adminUrl = adminLink(sessionId);
    return { ...result, sessionId, ...(adminUrl ? { adminUrl } : {}) };
  }

  function inManagedGroup(scope: ScopeId): boolean {
    const { kind, ref } = parseScopeId(scope);
    return kind === "group" && deps.managedGroups.recognizes(ref);
  }

  async function currentApprovals<T extends { record: PendingApprovalRecord; session: Pick<Session, "scopeId"> }>(
    pending: readonly T[],
  ): Promise<T[]> {
    const managed = pending.filter(({ session }) => inManagedGroup(session.scopeId));
    const actors = [...new Set(managed.flatMap(({ record }) => record.request?.actor.externalId ?? []))];
    const snapshot = actors.length
      ? await scopeMembershipSnapshot(
          { directory: deps.directory, identity: deps.identity, managedGroups: deps.managedGroups },
          actors[0]!,
          [...new Set(managed.map(({ session }) => session.scopeId))],
          actors,
        )
      : undefined;
    const rules = snapshot ? scopeRules(snapshot, snapshot.managedVersion) : live;
    const current: T[] = [];
    for (const row of pending) if (await approvalCurrentForSession(row.session, row.record, rules)) current.push(row);
    return current;
  }

  async function approvalCurrentForSession(
    session: Pick<Session, "scopeId">,
    record: PendingApprovalRecord,
    rules = live,
  ): Promise<boolean> {
    if (!actorAssertionActive(deps.identity, record.request?.actor)) return false;
    if (!inManagedGroup(session.scopeId)) return true;
    return authorizesCapabilityScope(
      {
        actorId: record.request!.actor.externalId,
        scopeId: session.scopeId,
        scopeVersion: record.request?.scopeVersion,
      },
      rules,
    );
  }

  async function approvalRecordIsCurrent(record: PendingApprovalRecord, knownSession?: Session): Promise<boolean> {
    const session = knownSession ?? (await deps.sessions.get(record.sessionId));
    return !!session && approvalCurrentForSession(session, record);
  }

  async function approvalsVisibleToViewer<T extends { record: PendingApprovalRecord; session: Session }>(
    viewer: string,
    candidates: T[],
  ): Promise<T[]> {
    const own = candidates.filter(({ record }) => samePerson(record.request?.actor.externalId, viewer));
    if (!own.length) return [];
    const raisedIn = [...new Map(own.map(({ session }) => [session.id, session])).values()];
    const member = await managedGroupMemberships(
      raisedIn.map((session) => session.scopeId),
      viewer,
    );
    const rostered = raisedIn.flatMap(({ id, scopeId }) => (inManagedGroup(scopeId) ? [id] : []));
    const participants = rostered.length ? await deps.sessions.participantsOfMany(rostered) : null;
    const joined = (session: Session): boolean =>
      !rostered.includes(session.id) ||
      participants?.get(session.id)?.some((principalId) => samePerson(principalId, viewer)) === true;
    return own.filter(({ session }) => member.get(session.scopeId) !== false && joined(session));
  }

  async function approvalVisibleToViewer(
    session: Session,
    viewer: string,
    record: PendingApprovalRecord,
  ): Promise<boolean> {
    return (await approvalsVisibleToViewer(viewer, [{ record, session }])).length === 1;
  }

  async function approvalResumable(
    session: Session,
    actorId: string,
    record: PendingApprovalRecord | null | undefined,
  ): Promise<"ok" | "expired" | "foreign_session" | "stale" | "not_requester"> {
    if (!record) return "expired";
    if (record.sessionId !== session.id) return "foreign_session";
    if (!(await approvalRecordIsCurrent(record, session))) return "stale";
    if (!(await approvalVisibleToViewer(session, actorId, record))) return "not_requester";
    return "ok";
  }

  async function pendingApprovals(
    raised: Array<{ key: string; record: PendingApprovalRecord; session: Session }>,
    viewer?: string,
  ): Promise<PendingApproval[]> {
    const candidates = await currentApprovals(raised);
    const visible = viewer ? await approvalsVisibleToViewer(viewer, candidates) : candidates;
    return visible.map(({ key, record: r, session }) => ({
      requestId: key,
      sessionId: session.id,
      command: r.command,
      reason: r.reason ?? "requires approval",
      ...(r.matched ? { matched: r.matched } : {}),
      ...(r.purpose ? { purpose: r.purpose } : {}),
      ...(r.summary ? { summary: r.summary } : {}),
      ...(r.summaryDetail ? { summaryDetail: r.summaryDetail } : {}),
      ...(r.grantModes ? { grantModes: r.grantModes } : {}),
      ...(r.grant ? { grantCovers: r.grant.covers } : {}),
      ...(r.grant?.caution ? { grantCaution: r.grant.caution } : {}),
      blocksInput: r.blocksInput !== false,
      ...(r.kind === "approval" ? { kind: r.kind } : {}),
      ...executesOnApprove(r),
      ...visibleCall(r),
    }));
  }

  async function pendingApprovalForSession(
    sessionId: string,
    opts: { blockingOnly: boolean; viewer?: string },
  ): Promise<PendingApproval[]> {
    if (!deps.approvals) return [];
    const [entries, session] = await Promise.all([
      deps.approvals.selectEntries({ where: { field: "sessionId", anyOfFold: [sessionId] } }),
      deps.sessions.get(sessionId),
    ]);
    if (!session) return [];
    return pendingApprovals(
      entries
        .filter(([, record]) => record.sessionId === session.id && !(opts.blockingOnly && record.blocksInput === false))
        .map(([key, record]) => ({ key, record, session })),
      opts.viewer,
    );
  }

  async function approvalsRaisedUnder(
    roots: readonly Session[],
    askers: (ids: string[]) => Promise<ReadonlyArray<Session | null>>,
  ) {
    const descendants = roots.length ? await deps.sessions.descendantsOf(roots.map(({ id }) => id)) : [];
    const under = new Set(descendants.map(({ id }) => id));
    const raisedIn = new Map(roots.map((session) => [session.id, session] as const));
    const ids = [...new Set([...raisedIn.keys(), ...under])];
    const entries = ids.length
      ? ((await deps.approvals?.selectEntries({ where: { field: "sessionId", anyOfFold: ids } })) ?? [])
      : [];
    const below = [...new Set(entries.map(([, record]) => record.sessionId))].filter(
      (id) => under.has(id) && !raisedIn.has(id),
    );
    for (const session of below.length ? await askers(below) : []) if (session) raisedIn.set(session.id, session);
    return {
      descendants,
      raised: entries.flatMap(([key, record]) => {
        const session = raisedIn.get(record.sessionId);
        return session ? [{ key, record, session }] : [];
      }),
    };
  }

  async function approvalsAwaitingDecision(
    tenant: Tenant,
    session: Session,
    viewer: string,
  ): Promise<PendingApproval[]> {
    const { raised } = await approvalsRaisedUnder([session], (ids) =>
      deps.sessions.getForParticipants(ids.map((id) => ({ principalId: viewer, sessionId: id }))),
    );
    const askers = new Map(raised.flatMap(({ session: s }) => (s.id === session.id ? [] : [[s.id, s] as const])));
    const { decided, replies } = await deps.runs.approvalDecisionsInFlight(
      tenant,
      raised.map(({ session: s }) => s.threadRef),
    );
    const awaiting = await pendingApprovals(
      raised.filter(({ key, record, session: s }) => {
        const raisedAt = record.createdAt ?? 0;
        const replied = replies.some(
          (reply) =>
            reply.threadRef === s.threadRef && reply.at >= raisedAt && declinedByReply(record, s.id, reply.actor),
        );
        return (decided.get(key) ?? -1) < raisedAt && !replied;
      }),
      viewer,
    );
    const listed = awaiting.map((approval) => {
      const asker = askers.get(approval.sessionId!);
      return asker ? { ...approval, blocksInput: false, subagent: subagentTitle(asker) } : approval;
    });
    return [...listed.filter((approval) => !approval.subagent), ...listed.filter((approval) => approval.subagent)];
  }

  async function pendingApprovalResultForThread(
    threadRef: string,
    viewer?: string,
    opts: { alwaysBlock?: boolean } = {},
  ): Promise<TurnResult | null> {
    const session = await deps.sessions.getByThread(threadRef);
    if (!session) return null;
    if (!opts.alwaysBlock && viewer && !(await sessionForViewer(session.id, viewer))) return null;
    const all = await pendingApprovalForSession(session.id, { blockingOnly: true });
    if (!all.length) return null;
    const approvals = viewer ? await pendingApprovalForSession(session.id, { blockingOnly: true, viewer }) : all;
    if (!approvals.length) {
      return {
        status: "pending_approval",
        sessionId: session.id,
        reason: "This conversation is waiting for someone else to resolve a pending approval.",
      };
    }
    return {
      status: "pending_approval",
      sessionId: session.id,
      reason: "Approve or decline the pending call to continue.",
      pendingApprovals: approvals,
    };
  }

  async function awaitRun(runId: string): Promise<TurnResult> {
    const timeoutMs = deps.runWaitMs ?? 60_000;
    const deadline = performance.now() + timeoutMs;
    let watch: SessionWatch | undefined;
    try {
      for (;;) {
        const run = await deps.runs.get(runId);
        if (!run) throw new Error(`run ${runId} not found`);
        if (isTerminal(run.status)) {
          return withAdminLink(
            run.result ?? { status: "failed", sessionId: run.sessionId, reason: "run produced no result" },
          );
        }
        watch ??= deps.runs.watchSession(run.sessionId);
        const shutdown = deps.shutdown?.();
        if (shutdown?.aborted) return { status: "queued", sessionId: run.sessionId, runId };
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error(`run ${runId} did not finish within ${timeoutMs}ms`);
        await watch.changed(Math.min(RUN_WAIT_FALLBACK_MS, remaining), shutdown);
      }
    } finally {
      watch?.close();
    }
  }

  async function mayUseSharedScope(kind: "channel" | "group", ref: string, actor: Principal): Promise<boolean> {
    if (!deps.identity.isInternal(actor)) return false;
    return principalCanAccessCurrentScope(actor.id, scopeId(kind, ref));
  }

  type RoomRule = (scopeVersion: string | undefined, own: boolean) => boolean;

  async function viewerRoomRule(kind: "channel" | "group", ref: string, viewer: string): Promise<RoomRule> {
    const scope = scopeId(kind, ref);
    if (await principalIsCurrentSharedScopeMember(viewer, scope)) {
      if (kind !== "group" || !deps.managedGroups.recognizes(ref)) return () => true;
      const current = await deps.managedGroups.version(ref);
      return (scopeVersion, own) => own || scopeVersion === current;
    }
    const isPublic =
      kind === "channel" &&
      (await deps.directory.channelPrivacy?.(ref).catch(swallowAs("run visibility: channel privacy", undefined))) ===
        false;
    const active = deps.identity.isInternal(deps.identity.classify(viewer));
    const readable = isPublic && active && (await principalCanReadScope(viewer, scope));
    return () => readable;
  }

  async function viewerMayUseRun(
    run: Run,
    viewer: string,
    rooms = new Map<string, Promise<RoomRule>>(),
  ): Promise<boolean> {
    const { kind, channelRef } = run.request.conversation;
    if (kind === "dm") return samePerson(run.request.actor.id, viewer);
    if (!channelRef) return false;
    const rule = await once(rooms, `${kind} ${channelRef}`, () => viewerRoomRule(kind, channelRef, viewer));
    return rule(run.request.scopeVersion, samePerson(run.request.actor.id, viewer));
  }

  async function runsVisibleTo(runs: readonly Run[], viewer: string): Promise<Run[]> {
    const rooms = new Map<string, Promise<RoomRule>>();
    const visible: Run[] = [];
    for (const run of runs) if (await viewerMayUseRun(run, viewer, rooms)) visible.push(run);
    return visible;
  }

  async function memberViews(ids: readonly string[]) {
    const [users, directory] = await Promise.all([
      deps.users?.resolve([...ids]).catch(swallowAs("members: user lookup", undefined)),
      deps.directory
        .getMany([...ids])
        .catch(swallowAs("members: directory lookup", new Map<string, DirectoryMember>())),
    ]);
    return (principalId: string) => {
      const member = directory.get(principalId);
      return {
        principalId,
        displayName: personLabel(principalId, { displayName: member?.displayName, user: users?.get(principalId) }),
        ...(member?.avatarUrl ? { avatarUrl: member.avatarUrl } : {}),
      };
    };
  }

  async function managedGroupMemberships(
    scopes: readonly ScopeId[],
    principalId: string,
  ): Promise<Map<ScopeId, boolean>> {
    const chatScopes = new Map<ScopeId, string>();
    for (const scope of scopes) {
      if (isSharedChatScope(scope)) chatScopes.set(scope, parseScopeId(scope).ref);
    }
    if (!chatScopes.size) return new Map();
    const internal = deps.identity.isInternal(deps.identity.classify(principalId));
    const rosters = internal ? await deps.managedGroups.rostersMany([...new Set(chatScopes.values())]) : undefined;
    return new Map<ScopeId, boolean>(
      [...chatScopes].map(
        ([scope, ref]) =>
          [scope, rosters?.get(ref)?.members.some((id) => samePerson(id, principalId)) === true] as const,
      ),
    );
  }

  async function managedGroupMembership(scope: ScopeId, principalId: string): Promise<boolean | undefined> {
    return (await managedGroupMemberships([scope], principalId)).get(scope);
  }

  async function authorizesAudienceScope(capability: CapabilityClaims, roomScope: ScopeId): Promise<boolean> {
    if (roomScope === capability.scopeId) {
      return app.authorizesCapabilityScope(scopeAuthorizationClaims(capability));
    }
    await deps.identity.refresh?.();
    if (!deps.identity.isInternal(deps.identity.classify(capability.actorId))) return false;
    return app.belongsToScope(capability.actorId, roomScope);
  }

  async function sessionAudienceFor(
    viewer: SessionViewer,
    resolvedRoomAudience?: () => Promise<Awaited<ReturnType<typeof roomAudience>>>,
  ): Promise<{
    inOwnPrivate: boolean;
    roomScope?: ScopeId;
    internalRoom: boolean;
    members?: Principal[];
    onlySessionId?: string;
    room?: SessionSearchRoom;
  } | null> {
    if (!("scopeId" in viewer)) return { inOwnPrivate: true, internalRoom: false };
    const { inOwnPrivate, roomScope } = selfReadAudience(viewer, viewer.actorId);
    if (inOwnPrivate) return { inOwnPrivate: true, internalRoom: false };
    if (!roomScope) return null;
    if (!(await authorizesAudienceScope(viewer, roomScope))) return null;
    const hydrated = await hydrateCapabilityMembers(viewer, deps.runs);
    const snapshotMissing = Boolean(hydrated.runId && !hydrated.members?.length);
    const { internalRoom, members } = snapshotMissing
      ? { internalRoom: false, members: [] as Principal[] }
      : await (resolvedRoomAudience ? resolvedRoomAudience() : roomAudience(hydrated));
    if (internalRoom && (!members.length || !(await allMembersInManagedGroup(roomScope, members)))) return null;
    if (!internalRoom && !viewer.sessionId) return null;
    return {
      inOwnPrivate: false,
      roomScope,
      internalRoom,
      ...(internalRoom ? { members } : {}),
      ...(!internalRoom ? { onlySessionId: viewer.sessionId } : {}),
      room: sessionSearchRoom(roomScope, viewer.sessionId, internalRoom),
    };
  }

  function sessionSearchRoom(
    roomScope: ScopeId,
    sessionId: string | undefined,
    internalRoom: boolean,
  ): SessionSearchRoom {
    return { scopeId: roomScope, sessionId, otherSessions: internalRoom ? "surface" : "none" };
  }

  function isPrivateWebRoomSession(
    session: Pick<Session, "id" | "threadRef" | "surface" | "parentSessionId">,
    audience: { room?: SessionSearchRoom },
  ): boolean {
    const room = audience.room;
    if (!room || session.id === room.sessionId) return false;
    if (session.parentSessionId !== undefined || isSubagentThreadRef(session.threadRef)) return true;
    return room.otherSessions === "none" || !isSharedRoomSession(session);
  }

  async function liveInternalMembers(roomScope: ScopeId): Promise<Principal[] | null> {
    const { kind, ref } = parseScopeId(roomScope);
    const liveMembers = await currentCompleteMembers(roomScope);
    if (liveMembers?.length) return liveMembers;
    if (
      (kind === "channel" || kind === "group") &&
      ((kind === "group" && deps.managedGroups.recognizes(ref)) ||
        (await deps.directory.rosterCoversAudience?.(ref, kind)) !== undefined)
    )
      return null;
    return [];
  }

  function hasAttestedInternalActor(
    claims: Pick<ScopeAuthorizationClaims, "actorId" | "botActor" | "members">,
  ): boolean {
    return (
      claims.botActor === true &&
      claims.members?.some((member) => member.id === claims.actorId && member.type === "internal") === true
    );
  }

  async function authorizesInternalRoom(rawClaims: ScopeAuthorizationClaims): Promise<boolean> {
    const claims = await hydrateCapabilityMembers(rawClaims, deps.runs);
    const { kind, ref } = parseScopeId(claims.scopeId);
    if (
      (kind !== "channel" && kind !== "group") ||
      !ref ||
      claims.internalAudience !== true ||
      claims.members?.some((member) => member.type !== "internal")
    )
      return false;
    try {
      if (!(await authorizesCapabilityScope(claims))) return false;
      if (!(await currentCompleteMembers(claims.scopeId))?.length) return false;
      return true;
    } catch (error) {
      return reportFailureAs("resolve room audience", false)(error);
    }
  }

  async function roomAudience(rawCapability: CapabilityClaims) {
    const denied = { internalRoom: false, publicRoom: true, members: [], audienceSets: async () => [] };
    try {
      const capability = await hydrateCapabilityMembers(rawCapability, deps.runs);
      const { inOwnPrivate, roomScope, internalRoom } = selfReadAudience(capability, capability.actorId);
      if (!inOwnPrivate && !internalRoom) return denied;
      const liveMembers = roomScope ? await liveInternalMembers(roomScope) : [];
      if (liveMembers === null) return denied;
      const signedMembers = capability.members;
      const signedAndLive = new Map<string, Principal>();
      for (const member of [...(signedMembers ?? []), ...liveMembers]) signedAndLive.set(personKey(member.id), member);
      const actor = { id: capability.actorId, type: "internal" } as const;
      const includeActor = !signedAndLive.has(personKey(actor.id));
      if (includeActor && !isSystemActor(actor.id)) signedAndLive.set(personKey(actor.id), actor);
      const audience = [...signedAndLive.values()];
      const members = includeActor && isSystemActor(actor.id) ? [...audience, actor] : audience;
      if (
        !members.length ||
        !members.every(
          (member) =>
            Boolean(personKey(member.id)) &&
            member.type === "internal" &&
            deps.identity.isInternal(deps.identity.classify(member.id)),
        )
      )
        return denied;
      const publicRoom =
        !inOwnPrivate &&
        (roomScope === undefined || !liveMembers.length || !(await membershipControlsScope(roomScope)));
      const entitle = entitledScopes(isOwnScopeBotWork(capability));
      const orgScope = scopeId("org", orgIdOf());
      return {
        internalRoom: true,
        publicRoom,
        members,
        audienceSets: async () =>
          roomScope && !publicRoom && signedMembers?.length
            ? audience.map((member) => new Set(entitle(member, roomScope, orgScope)))
            : [],
      };
    } catch (error) {
      return reportFailureAs("resolve room audience", denied)(error);
    }
  }

  async function roomAudienceSets(capability: CapabilityClaims) {
    const { internalRoom, audienceSets } = await roomAudience(capability);
    return { internalRoom, audienceSets: await audienceSets() };
  }

  function grantsReachRoom(
    ownerScopeId: ScopeId,
    grants: readonly Grant[],
    roomScope: ScopeId,
    internalRoom: boolean,
    audienceSets: readonly ReadonlySet<ScopeId>[],
  ): boolean {
    const orgScope = scopeId("org", orgIdOf());
    if (grants.some((g) => g.granteeScopeId === roomScope || (internalRoom && g.granteeScopeId === orgScope))) {
      return true;
    }
    if (!internalRoom || audienceSets.length < 2) return false;
    const granteeSet = new Set(grants.map((g) => g.granteeScopeId));
    return (
      grants.some((g) => audienceSets.some((scopes) => scopes.has(g.granteeScopeId))) &&
      audienceSets.every((scopes) => scopes.has(ownerScopeId) || [...scopes].some((scope) => granteeSet.has(scope)))
    );
  }

  async function filterRoomAudienceSessions(
    sessions: readonly Session[],
    audience: {
      inOwnPrivate: boolean;
      onlySessionId?: string;
      members?: Principal[];
      room?: SessionSearchRoom;
    },
  ): Promise<Session[]> {
    if (audience.inOwnPrivate || !sessions.length) return [...sessions];
    if (audience.onlySessionId) return sessions.filter((session) => session.id === audience.onlySessionId);
    return filterSessionsByParticipants(
      deps.sessions,
      sessions,
      audience.members?.map((member) => member.id) ?? [],
      audience.room?.sessionId,
    );
  }

  async function sessionsForViewer(viewer: SessionViewer): Promise<Session[]> {
    const audience = await sessionAudienceFor(viewer);
    if (!audience) return [];
    if (audience.onlySessionId) {
      const session = await sessionForViewer(audience.onlySessionId, viewer.actorId, true);
      if (
        !session ||
        session.ephemeral ||
        (session.surface !== undefined && UNLISTED_SESSION_SURFACES.has(session.surface)) ||
        session.scopeId !== audience.roomScope ||
        !sessionVisibleTo(viewer, session)
      )
        return [];
      return [session];
    }
    const sessions = await deps.sessions.listByParticipant(viewer.actorId, {
      botActor: viewer.botActor,
      ...(audience.roomScope ? { scopeId: audience.roomScope } : {}),
      ...(audience.inOwnPrivate ? {} : { shared: true }),
    });
    const allowed = await managedGroupMemberships(
      sessions.map((session) => session.scopeId),
      viewer.actorId,
    );
    const scoped = sessions.filter(
      (session) => !isPrivateWebRoomSession(session, audience) && allowed.get(session.scopeId) !== false,
    );
    return filterRoomAudienceSessions(scoped, audience);
  }

  async function scopesForViewer(principalId: string): Promise<ParticipantScope[]> {
    const scopes = await deps.sessions.participantScopes(principalId);
    const allowed = await managedGroupMemberships(
      scopes.map((scope) => scope.scopeId),
      principalId,
    );
    return scopes.filter((scope) => allowed.get(scope.scopeId) !== false);
  }

  async function allMembersInManagedGroup(roomScope: ScopeId, members: readonly Principal[]): Promise<boolean> {
    const { kind, ref } = parseScopeId(roomScope);
    if (kind !== "group" || !deps.managedGroups.recognizes(ref)) return true;
    const groupMembers = await deps.managedGroups.members(ref);
    const people = members.filter((member) => !actsAsScope(member.id, roomScope)).map((member) => member.id);
    return !!groupMembers?.length && people.length > 0 && hasAllPeople(groupMembers, people);
  }

  async function canReadRoomSession(
    session: Session,
    capability: CapabilityClaims,
    members: readonly Principal[],
  ): Promise<boolean> {
    const { inOwnPrivate, roomScope } = selfReadAudience(capability, capability.actorId);
    if (inOwnPrivate || !roomScope || session.scopeId !== roomScope) return false;
    if (
      session.ephemeral ||
      (session.surface !== undefined && UNLISTED_SESSION_SURFACES.has(session.surface)) ||
      !sessionVisibleTo(capability, session)
    )
      return false;
    if (!(await authorizesAudienceScope(capability, roomScope))) return false;
    if (
      !members.length ||
      !members.every(
        (member) => member.type === "internal" && deps.identity.isInternal(deps.identity.classify(member.id)),
      )
    )
      return false;
    if (!(await allMembersInManagedGroup(roomScope, members))) return false;
    return !isPrivateWebRoomSession(session, { room: sessionSearchRoom(roomScope, capability.sessionId, true) });
  }

  async function sessionForViewer(
    sessionId: string,
    principalId: string,
    shared = false,
    memberships = new Map<string, Promise<boolean | undefined>>(),
  ): Promise<Session | null> {
    const session = await deps.sessions.getForParticipant(
      sessionId,
      principalId,
      shared ? { shared: true } : undefined,
    );
    if (!session) return null;
    const member = await once(memberships, session.scopeId, () => managedGroupMembership(session.scopeId, principalId));
    return member === false ? null : session;
  }

  async function contextsFor(principalId: string): Promise<ContextSummary[]> {
    const personal = scopeId("personal", principalId);
    const byScope = new Map<ScopeId, ContextSummary>();
    byScope.set(personal, { scopeId: personal, kind: "personal", name: null, sessionCount: 0, lastActivityAt: null });
    if (deps.identity.isInternal(deps.identity.classify(principalId))) {
      for (const c of await deps.directory.listChannelsFor(principalId)) {
        const sid = scopeId("channel", c.channelId);
        byScope.set(sid, {
          scopeId: sid,
          kind: "channel",
          name: c.name,
          ...(c.isPrivate !== undefined ? { isPrivate: c.isPrivate } : {}),
          sessionCount: 0,
          lastActivityAt: null,
        });
      }
    }
    for (const scope of await scopesForViewer(principalId)) {
      const { kind, ref } = parseScopeId(scope.scopeId);
      if (scope.scopeId !== personal && kind !== "channel" && kind !== "group") continue;
      let ctx = byScope.get(scope.scopeId);
      if (
        !ctx &&
        kind === "group" &&
        !deps.managedGroups.recognizes(ref) &&
        (await deps.directory.groupMember(ref, principalId))
      ) {
        ctx = {
          scopeId: scope.scopeId,
          kind: "group",
          name: scope.channelName ?? null,
          sessionCount: 0,
          lastActivityAt: null,
        };
      }
      if (!ctx) continue;
      if (!ctx.name && scope.channelName) ctx.name = scope.channelName;
      ctx.sessionCount += scope.sessionCount;
      if (scope.lastActivityAt !== null) ctx.lastActivityAt = Math.max(ctx.lastActivityAt ?? 0, scope.lastActivityAt);
      byScope.set(scope.scopeId, ctx);
    }
    const slackGroups = [...byScope.values()].filter((ctx) => ctx.kind === "group");
    const rosters = await deps.directory
      .groupRosters(slackGroups.map((ctx) => parseScopeId(ctx.scopeId).ref))
      .catch(swallowAs("contexts: group DM rosters", new Map<string, DirectoryMember[]>()));
    for (const ctx of slackGroups) {
      const roster = rosters.get(parseScopeId(ctx.scopeId).ref);
      if (!roster) continue;
      ctx.groupMembers = roster
        .filter((member) => !samePerson(member.principalId, principalId))
        .map((member) => ({
          principalId: member.principalId,
          displayName: member.displayName,
          ...(member.avatarUrl?.startsWith("https://") ? { avatarUrl: member.avatarUrl } : {}),
        }));
    }
    return [...byScope.values()].sort((a, b) => {
      if (a.kind === "personal") return -1;
      if (b.kind === "personal") return 1;
      return (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);
    });
  }

  async function filesForViewer(
    tenant: Tenant,
    principalId: string,
    ownScopeBotWork: boolean,
    opts?: ListOwnedOptions,
    inScope?: ScopeId,
    capability?: CapabilityClaims | null,
    withEtag?: boolean,
  ): Promise<FileListPage> {
    const listOptions = { ...opts, ...(inScope ? { createdInScope: inScope } : {}) };
    const listPage = async (
      scopes: readonly ScopeId[],
      refs: Parameters<typeof deps.files.listDocuments>[1],
      isOwned: (ownerScopeId: ScopeId) => boolean,
    ): Promise<FileListPage> => {
      const page = await deps.files.listDocuments(scopes, refs, listOptions);
      const items = page.files.map((f) => toFileItem(f, { withEtag }));
      return {
        owned: items.filter((f) => isOwned(f.ownerScopeId)),
        shared: items.filter((f) => !isOwned(f.ownerScopeId)),
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    };
    const owner = opts?.ownerScope;
    const sharedFileRefs = (granteeScopeIds: readonly ScopeId[], skip: boolean, keep?: (group: Grant[]) => boolean) =>
      skip ? [] : sharedRefs(tenant, "file", granteeScopeIds, principalId, ownScopeBotWork, owner, keep);
    const { inOwnPrivate, roomScope } = selfReadAudience(capability, principalId);
    if (inOwnPrivate) {
      const myScopes = await currentResourceScopesForViewer(principalId, ownScopeBotWork, owner);
      const ownedScopes = new Set(myScopes);
      const refs = await sharedFileRefs(myScopes, !myScopes.length || Boolean(owner && ownedScopes.has(owner)));
      return listPage(myScopes, refs, (ownerScopeId) => ownedScopes.has(ownerScopeId));
    }
    if (!roomScope || (inScope && inScope !== roomScope) || !(await authorizesAudienceScope(capability!, roomScope))) {
      return { owned: [], shared: [] };
    }
    if (owner === roomScope) return listPage([roomScope], [], () => true);
    const room = await roomGrants(capability!, roomScope);
    const refs = await sharedFileRefs(
      room.granteeScopeIds,
      Boolean(owner && room.readableScopes.includes(owner)),
      room.reaches,
    );
    return listPage(room.readableScopes, refs, (ownerScopeId) => {
      if (ownerScopeId === roomScope) return true;
      if (ownScopeBotWork) return false;
      const parsed = parseScopeId(ownerScopeId);
      return parsed.kind === "personal" && samePerson(parsed.ref, principalId);
    });
  }

  async function sharedRefs(
    tenant: Tenant,
    kind: ResourceKind,
    granteeScopeIds: readonly ScopeId[],
    principalId: string,
    ownScopeBotWork: boolean,
    owner?: ScopeId,
    keep: (group: Grant[]) => boolean = () => true,
  ): Promise<{ ownerScopeId: ScopeId; id: string }[]> {
    const grants = await deps.acl.find(tenant, {
      granteeScopeIds,
      ...(owner ? { ownerScopeId: owner } : {}),
      ...(kind === "file" ? {} : { kind }),
    });
    return [
      ...Map.groupBy(
        grants.filter(
          (g) => parseRef(g.ref).kind === kind && loadsScopeContext(principalId, g.ownerScopeId, ownScopeBotWork),
        ),
        resourceKey,
      ).values(),
    ]
      .filter(keep)
      .map((group) => ({ ownerScopeId: group[0]!.ownerScopeId, id: group[0]!.ref }));
  }

  async function roomGrants(capability: CapabilityClaims, roomScope: ScopeId) {
    const orgScope = scopeId("org", orgIdOf());
    const { internalRoom, audienceSets } = await roomAudienceSets(capability);
    return {
      granteeScopeIds: internalRoom
        ? [...new Set([roomScope, orgScope, ...audienceSets.flatMap((scopes) => [...scopes])])]
        : [roomScope],
      readableScopes: internalRoom ? [roomScope, orgScope] : [roomScope],
      reaches: (group: Grant[]) =>
        grantsReachRoom(group[0]!.ownerScopeId, group, roomScope, internalRoom, audienceSets),
    };
  }

  async function sharedRefsForViewer(
    tenant: Tenant,
    kind: ResourceKind,
    principalId: string,
    capability?: CapabilityClaims | null,
  ): Promise<{ ownerScopeId: ScopeId; id: string }[]> {
    const ownScopeBotWork = capability ? isOwnScopeBotWork(capability) : false;
    const { inOwnPrivate, roomScope } = selfReadAudience(capability, principalId);
    if (inOwnPrivate) {
      const myScopes = await currentResourceScopesForViewer(principalId, ownScopeBotWork);
      return sharedRefs(tenant, kind, myScopes, principalId, ownScopeBotWork);
    }
    if (!roomScope || !(await authorizesAudienceScope(capability!, roomScope))) return [];
    const room = await roomGrants(capability!, roomScope);
    return sharedRefs(tenant, kind, room.granteeScopeIds, principalId, ownScopeBotWork, undefined, room.reaches);
  }

  async function currentResourceScopesForViewer(
    principalId: string,
    ownScopeBotWork: boolean,
    owner?: ScopeId,
    canReadScope = principalCanReadScope,
  ): Promise<ScopeId[]> {
    const actor = deps.identity?.classify(principalId);
    if (actor && !deps.identity?.isInternal(actor)) return [];
    const scopes = new Set<ScopeId>([
      scopeId("personal", principalId),
      ...(actor?.teamIds ?? []).map((teamId) => scopeId("team", teamId)),
      scopeId("org", orgIdOf()),
    ]);
    try {
      if (
        owner &&
        loadsScopeContext(principalId, owner, ownScopeBotWork) &&
        (scopes.has(owner) || (parseScopeId(owner).kind === "persona" && (await canReadScope(principalId, owner))))
      ) {
        return [owner];
      }
      const [sessionScopes, channels, groups, personas] = await Promise.all([
        deps.sessions ? scopesForViewer(principalId) : Promise.resolve([]),
        deps.directory ? deps.directory.listChannelsFor(principalId) : Promise.resolve([]),
        deps.directory?.listGroupsFor?.(principalId) ?? Promise.resolve([]),
        deps.personas?.list(principalId),
      ]);
      const historical = new Set(sessionScopes.map((scope) => scope.scopeId));
      for (const channel of channels) {
        const scope = scopeId("channel", channel.channelId);
        if (channel.isPrivate === true || historical.has(scope)) scopes.add(scope);
      }
      for (const groupId of groups) scopes.add(scopeId("group", groupId));
      for (const scope of historical) if (isSharedChatScope(scope)) scopes.add(scope);
      if (personas?.status === "ok") for (const persona of personas.value) scopes.add(scopeId("persona", persona.id));
    } catch (error) {
      swallow("app: current resource scopes for viewer", error);
    }
    return [...scopes].filter((scope) => loadsScopeContext(principalId, scope, ownScopeBotWork));
  }

  async function canUseContext(principalId: string, targetScope: ScopeId): Promise<boolean> {
    return principalCanAccessCurrentScope(principalId, targetScope);
  }

  const scopeMembershipDeps = {
    managedGroups: deps.managedGroups,
    ...(deps.directory ? { directory: deps.directory } : {}),
    ...(deps.identity ? { identity: deps.identity } : {}),
    ...(deps.teams ? { teams: deps.teams } : {}),
    ...(deps.personas ? { personas: deps.personas } : {}),
  };

  function scopeRules(membership: ScopeMembershipDeps, managedVersion: (ref: string) => Promise<string | undefined>) {
    const canReadScope = createCanReadScope(membership);
    const canWriteScope = createCanWriteScope(membership);
    const canManageScope = createCanManageScope(membership);
    const managesArtifactHome = createManagesArtifactHome(membership, canManageScope);
    const channelPrivacy = (ref: string) => membership.directory?.channelPrivacy?.(ref).catch(() => undefined);

    async function canAccessCurrentScope(principalId: string, targetScope: ScopeId): Promise<boolean> {
      if (await canWriteScope(principalId, targetScope)) return true;
      const { kind, ref } = parseScopeId(targetScope);
      if (kind !== "channel") return false;
      if (!deps.identity.isInternal(deps.identity.classify(principalId))) return false;
      if ((await channelPrivacy(ref)) !== false) return false;
      return canReadScope(principalId, targetScope);
    }

    function ownerReaches(principalId: string, owner: ScopeId): Promise<boolean> {
      return (parseScopeId(owner).kind === "persona" ? canReadScope : canAccessCurrentScope)(principalId, owner);
    }

    async function canUseWriteGrant(principalId: string, targetScope: ScopeId): Promise<boolean> {
      const { kind, ref } = parseScopeId(targetScope);
      const publicChannel = kind === "channel" && (await channelPrivacy(ref)) === false;
      return publicChannel ? canAccessCurrentScope(principalId, targetScope) : canWriteScope(principalId, targetScope);
    }

    async function appPermission(
      d: AppAccess,
      principalId: string,
      grantsOf: () => Promise<readonly Grant[]>,
    ): Promise<"read" | "write" | null> {
      if (!principalId) return null;
      const { kind } = parseScopeId(d.ownerScopeId);
      if (await managesArtifactHome(d.ownerScopeId, d.createdBy, principalId)) return "write";
      if (isManageableCreationScope(d.createdInScope) && (await canWriteScope(principalId, d.createdInScope!)))
        return "write";
      let canRead = kind === "org" && (await canAccessCurrentScope(principalId, d.ownerScopeId));
      for (const g of await grantsOf()) {
        if (g.permission !== "read" && g.permission !== "write") continue;
        if (!(await canAccessCurrentScope(principalId, g.granteeScopeId))) continue;
        if (g.permission === "write" && (await canUseWriteGrant(principalId, g.granteeScopeId))) return "write";
        canRead = true;
      }
      if (canRead) return "read";
      return (await ownerReaches(principalId, d.ownerScopeId)) ? "read" : null;
    }

    return {
      canReadScope,
      canWriteScope,
      canManageScope,
      managesArtifactHome,
      canAccessCurrentScope,
      canUseWriteGrant,
      ownerReaches,
      appPermission,
      managedVersion,
    };
  }

  const live = scopeRules(scopeMembershipDeps, (ref) => deps.managedGroups.version(ref));

  function rulesForRequest() {
    const { personas } = deps;
    const roles = new Map<string, Promise<PersonaRole | null>>();
    return scopeRules(
      {
        ...scopeMembershipDeps,
        ...(personas
          ? {
              personas: {
                role: (id: string, persona: string) =>
                  once(roles, `${id} ${persona}`, () => personas.role(id, persona)),
              },
            }
          : {}),
      },
      (ref) => deps.managedGroups.version(ref),
    );
  }
  const {
    canReadScope: principalCanReadScope,
    canWriteScope: principalCanWriteScope,
    canManageScope: principalCanManageScope,
    managesArtifactHome: principalManagesArtifactHome,
    canAccessCurrentScope: principalCanAccessCurrentScope,
    canUseWriteGrant: principalCanUseWriteGrant,
  } = live;

  async function mayWriteSession(
    principalId: string,
    session: Pick<Session, "threadRef" | "scopeId">,
    sharedAccess = new Map<string, Promise<boolean>>(),
  ): Promise<boolean> {
    const actor = deps.identity.classify(principalId);
    if (!deps.identity.isInternal(actor)) return false;
    const { kind, ref } = parseScopeId(session.scopeId);
    if (kind === "personal") return session.scopeId === scopeId("personal", actor.id);
    if (kind !== "channel" && kind !== "group") return false;
    const subagent = isSubagentThreadRef(session.threadRef);
    const key = subagent ? `subagent ${session.scopeId}` : session.scopeId;
    return once(sharedAccess, key, () =>
      subagent ? principalCanWriteScope(actor.id, session.scopeId) : mayUseSharedScope(kind, ref, actor),
    );
  }

  async function canContinueOnWeb(
    principalId: string,
    session: Pick<Session, "threadRef" | "scopeId" | "type">,
    sharedAccess?: Map<string, Promise<boolean>>,
  ): Promise<boolean> {
    if (!session.threadRef.startsWith("web:") && !isSubagentThreadRef(session.threadRef)) return false;
    return mayWriteSession(principalId, session, sharedAccess);
  }

  const principalIsCurrentSharedScopeMember = createIsCurrentSharedScopeMember(scopeMembershipDeps);

  const membershipControlsScope = createMembershipControlsScope(scopeMembershipDeps);
  const currentCompleteMembers = createCurrentScopeMembers(scopeMembershipDeps, true);

  async function authorizesCapabilityScope(rawClaims: ScopeAuthorizationClaims, rules = live): Promise<boolean> {
    const claims = await hydrateCapabilityMembers(rawClaims, deps.runs);
    await deps.identity.refresh?.();
    if (!deps.identity.isInternal(deps.identity.classify(claims.actorId))) return false;
    const { kind, ref } = parseScopeId(claims.scopeId);
    const privateChannel =
      kind === "channel" && (await deps.directory.channelPrivacy?.(ref).catch(() => undefined)) === true;
    const capabilityMembership = privateChannel
      ? await deps.directory.channelMembership(ref, claims.actorId).catch(() => undefined)
      : undefined;
    const attestedBot =
      privateChannel &&
      hasAttestedInternalActor(claims) &&
      claims.internalAudience === true &&
      capabilityMembership !== true &&
      (await deps.users?.resolve([claims.actorId]))?.get(claims.actorId)?.kind === "app";
    if (
      (kind === "channel" &&
        !(
          actsAsScope(claims.actorId, claims.scopeId) ||
          attestedBot ||
          (capabilityMembership ?? (await rules.canAccessCurrentScope(claims.actorId, claims.scopeId)))
        )) ||
      (kind === "group" && !(await rules.canWriteScope(claims.actorId, claims.scopeId)))
    ) {
      return false;
    }
    if (kind !== "group" || !deps.managedGroups.recognizes(ref)) return true;
    return (
      (await rules.canManageScope(claims.actorId, claims.scopeId)) &&
      claims.scopeVersion === (await rules.managedVersion(ref))
    );
  }

  async function artifactAuthor(ownerScopeId: ScopeId, ref: string): Promise<string | undefined> {
    const { kind } = parseScopeId(ownerScopeId);
    if (kind !== "channel" && kind !== "group") return undefined;
    const r = parseRef(ref);
    if (r.kind === "skill") return (await deps.skills.get(r.id))?.createdBy;
    if (r.kind === "cron") return (await deps.crons.get(r.id))?.createdBy;
    if (r.kind === "deploy") {
      const d = await deps.deploy.getApp(r.id);
      return d?.id === r.id ? d.createdBy : undefined;
    }
    if (r.kind === "file") return (await deps.files.resolveByIds([{ ownerScopeId, id: r.id }]))[0]?.createdBy;
    return undefined;
  }

  function recordAudit(e: AuditEvent): void {
    recordAuditInBinding(deps.auditLog, e);
  }

  function recordError(e: Omit<ErrorEvent, "ts">, error?: unknown): void {
    recordErrorInBinding(deps.errors, e, error);
  }

  function administersScope(principalId: string, scope: ScopeId): Promise<boolean> {
    return deps.admin.canAdminister(ambientTenant(), deps.identity.classify(principalId), scope);
  }

  async function canManageSkill(
    skill: Pick<Skill, "id" | "scopeId" | "createdBy">,
    principalId: string,
    botWork: boolean,
    grants?: readonly Grant[],
  ): Promise<boolean> {
    if (!loadsScopeContext(principalId, skill.scopeId, botWork)) return false;
    if (await principalManagesArtifactHome(skill.scopeId, skill.createdBy, principalId)) return true;
    const ref = encodeRef(skillRef(skill.id));
    return (await artifactGrantPermission(skill.scopeId, ref, principalId, grants)) === "write";
  }

  async function manageableSkills(
    tenant: Tenant,
    skills: readonly Pick<Skill, "id" | "scopeId" | "createdBy">[],
    principalId: string,
    botWork: boolean,
  ): Promise<Set<string>> {
    const resources = skills.map((s) => ({ ownerScopeId: s.scopeId, ref: encodeRef(skillRef(s.id)) }));
    const grants = resources.length
      ? ((await deps.acl?.find(tenant, { resources }).catch(reportFailureAs("skill grants", []))) ?? [])
      : [];
    const of = (s: Pick<Skill, "id" | "scopeId">) =>
      grants.filter((g) => g.ownerScopeId === s.scopeId && g.ref === encodeRef(skillRef(s.id)));
    const ok = await Promise.all(skills.map((s) => canManageSkill(s, principalId, botWork, of(s))));
    return new Set(skills.filter((_, i) => ok[i]).map((s) => s.id));
  }

  async function republishIfShared(skill: Skill, editorId: string): Promise<Skill> {
    if (skill.status === "published") return skill;
    if (!authorPublishesSkill(skill.scopeId)) return skill;
    await deps.skills.review(skill.id, "system:skill-authoring", skill.manifest.requiredCapabilities);
    const published = await deps.skills.publish(skill.id);
    recordAudit({
      at: Date.now(),
      principalId: editorId,
      action: "skill_review",
      resource: skill.id,
      scopeLabel: skill.scopeId,
    });
    return published;
  }

  async function artifactGrantPermission(
    ownerScopeId: ScopeId,
    ref: string,
    principalId: string,
    preloaded?: readonly Grant[],
  ): Promise<Permission | null> {
    let best: Permission | null = null;
    const grants =
      preloaded ??
      (await deps.acl?.grantsFor(ambientTenant(), ownerScopeId, ref).catch(reportFailureAs("artifact grants", []))) ??
      [];
    for (const g of grants) {
      if (g.permission !== "read" && g.permission !== "write") continue;
      if (g.permission === "read" && principalId.includes("@") && g.granteeScopeId === personalScope(principalId)) {
        best = "read";
        continue;
      }
      if (!(await principalCanAccessCurrentScope(principalId, g.granteeScopeId))) continue;
      if (g.permission === "write" && (await principalCanUseWriteGrant(principalId, g.granteeScopeId))) return "write";
      best = "read";
    }
    return best;
  }

  async function effectiveAppPermission(d: PublishedApp, principalId: string): Promise<Permission | null> {
    if (!principalId || deps.identity.deactivationSource?.(principalId) === "manual") return null;
    if (await principalCanWriteScope(principalId, d.ownerScopeId)) return "write";
    const granted = await artifactGrantPermission(d.ownerScopeId, encodeRef(deployRef(d.id)), principalId);
    if (granted) return granted;
    return (await live.ownerReaches(principalId, d.ownerScopeId)) ? "read" : null;
  }

  async function principalCanReadApp(d: PublishedApp, principalId: string): Promise<boolean> {
    return (await effectiveAppPermission(d, principalId)) != null;
  }

  const appResource = (d: AppAccess) => ({
    ownerScopeId: d.ownerScopeId,
    ref: encodeRef(deployRef(d.id)),
  });
  const resourceKey = (r: { ownerScopeId: ScopeId; ref: string }) => `${r.ownerScopeId}\n${r.ref}`;

  async function appGrants(tenant: Tenant, publishedApps: readonly AppAccess[]): Promise<readonly Grant[]> {
    return (
      (await deps.acl
        ?.find(tenant, { resources: publishedApps.map(appResource) })
        .catch(swallowAs("app permissions: grants", []))) ?? []
    );
  }

  function principalGitPermission(d: AppAccess, principalId: string): Promise<"read" | "write" | null> {
    return live.appPermission(d, principalId, () => appGrants(ambientTenant(), [d]));
  }

  async function snapshotRules(tenant: Tenant, principalId: string, scopes: readonly ScopeId[]) {
    const snapshot = await scopeMembershipSnapshot(
      {
        directory: deps.directory,
        ...(deps.identity ? { identity: deps.identity } : {}),
        managedGroups: deps.managedGroups,
        ...(deps.personas ? { personas: deps.personas } : {}),
        ...(deps.teams
          ? {
              teams: {
                memberTeams: (id: string, teamIds: readonly string[]) => deps.teams!.memberTeams(tenant, id, teamIds),
              },
            }
          : {}),
      },
      principalId,
      scopes,
    );
    return scopeRules(snapshot, snapshot.managedVersion);
  }

  async function belongsToScopes(
    tenant: Tenant,
    principalId: string,
    scopes: readonly ScopeId[],
  ): Promise<Map<ScopeId, boolean>> {
    const unique = [...new Set(scopes)];
    if (unique.length === 0) return new Map();
    const rules = await snapshotRules(tenant, principalId, unique);
    return new Map(
      await Promise.all(
        unique.map(async (scope) => [scope, await rules.canAccessCurrentScope(principalId, scope)] as const),
      ),
    );
  }

  async function canReadScopes(
    tenant: Tenant,
    principalId: string,
    scopes: readonly ScopeId[],
  ): Promise<Map<ScopeId, boolean>> {
    const unique = [...new Set(scopes)];
    if (unique.length === 0) return new Map();
    const rules = await snapshotRules(tenant, principalId, unique);
    const orgScope = scopeId("org", orgIdOf());
    return new Map(
      await Promise.all(
        unique.map(async (scope) => {
          const { kind } = parseScopeId(scope);
          if (kind === "org" && scope !== orgScope) return [scope, false] as const;
          return [scope, await rules.canReadScope(principalId, scope)] as const;
        }),
      ),
    );
  }

  async function appPermissions(
    tenant: Tenant,
    publishedApps: readonly AppAccess[],
    principalId: string,
  ): Promise<Array<"read" | "write" | null>> {
    if (!principalId || !publishedApps.length) return publishedApps.map(() => null);
    const grants = await appGrants(tenant, publishedApps);
    const scopes = [
      ...publishedApps.flatMap((d) => [d.ownerScopeId, ...(d.createdInScope ? [d.createdInScope] : [])]),
      ...grants.map((g) => g.granteeScopeId),
    ];
    const rules = await snapshotRules(tenant, principalId, scopes);
    const byResource = Map.groupBy(grants, resourceKey);
    return Promise.all(
      publishedApps.map((d) =>
        rules.appPermission(d, principalId, async () => byResource.get(resourceKey(appResource(d))) ?? []),
      ),
    );
  }

  async function ownedSignalRun(
    dedupeKey: string,
    threadRef: string,
  ): Promise<{ runId: string } | { mismatch: true } | undefined> {
    const ownerRunId = await deps.signals?.runForDedupeKey(dedupeKey);
    if (!ownerRunId) return undefined;
    const recorded = await deps.signals?.outcome(ownerRunId, { dedupeKey });
    const signalThread = recorded?.threadRef ?? (await deps.runs.get(ownerRunId))?.sessionId;
    return signalThread === threadRef ? { runId: ownerRunId } : { mismatch: true };
  }
  async function resolveSteeredSignal(
    runId: string,
    ref: SignalLookupRef,
  ): Promise<
    | { terminal: false }
    | {
        terminal: true;
        outcome?: SignalOutcome;
        deferred?: "pending_approval" | "project_version_changed";
        error?: unknown;
      }
  > {
    const after = await deps.runs.get(runId);
    if (after && !isTerminal(after.status)) return { terminal: false };
    const { errors, deferred } = await replayOrphanedRunSignals(runId);
    const outcome = await deps.signals!.outcome(runId, ref);
    const id = outcome?.id ?? ("id" in ref ? ref.id : undefined);
    const deferredReason = id ? deferred.get(id) : undefined;
    return {
      terminal: true,
      ...(outcome ? { outcome } : {}),
      ...(deferredReason ? { deferred: deferredReason } : {}),
      ...(id && (!outcome || outcome.status === "pending") && errors.has(id) ? { error: errors.get(id) } : {}),
    };
  }
  async function resolveSteerOutcome(runId: string, ref: SignalLookupRef): Promise<SteerResult> {
    const resolved = await resolveSteeredSignal(runId, ref);
    if (!resolved.terminal) return { sent: true };
    if (resolved.error) throw resolved.error;
    const status = resolved.outcome?.status;
    if (status === "consumed") return { sent: true, terminal: true, outcome: "consumed" };
    if (status === "replayed" || status === "pending") return { sent: true, terminal: true, outcome: "replayed" };
    return { sent: true, terminal: true, outcome: "refused" };
  }
  async function resolveDedupedSteer(
    dedupeKey: string,
    threadRef: string,
  ): Promise<SteerResult | { mismatch: true } | undefined> {
    const matched = await ownedSignalRun(dedupeKey, threadRef);
    if (!matched || "mismatch" in matched) return matched;
    return resolveSteerOutcome(matched.runId, { dedupeKey });
  }
  async function steerRun(run: Run, sent: RunSignal, queued?: { tenant: Tenant; id: string }): Promise<SteerResult> {
    const request = sent.request;
    const signal = request?.origin
      ? { ...sent, request: { ...request, origin: withMessageId(request.origin, isSessionTurn(request)) } }
      : sent;
    const signalId = queued
      ? await deps.runs.steerQueued(queued.tenant, queued.id, run.id, signal, deps.signals!)
      : await deps.signals!.send(run.id, signal);
    if (signalId) return resolveSteerOutcome(run.id, { id: signalId });
    if (signal.dedupeKey) {
      const prior = await resolveDedupedSteer(signal.dedupeKey, run.sessionId);
      if (prior && "sent" in prior) return prior;
    }
    return { sent: false };
  }
  async function replayOrphanedRunSignals(runId: string): Promise<{
    errors: Map<string, unknown>;
    deferred: Map<string, "pending_approval" | "project_version_changed">;
  }> {
    const empty = {
      errors: new Map<string, unknown>(),
      deferred: new Map<string, "pending_approval" | "project_version_changed">(),
    };
    if (!deps.signals) return empty;
    const signals = deps.signals;
    if ((await signals.pending(runId)).length === 0) return empty;
    return deps.advisoryLock.withLock(`run-signal-replay:${runId}`, async () => {
      const errors = new Map<string, unknown>();
      const deferred = new Map<string, "pending_approval" | "project_version_changed">();
      const pending = await signals.pending(runId);
      if (pending.length === 0) return { errors, deferred };
      const completed = await deps.runs.get(runId);
      for (let i = 0; i < pending.length; i++) {
        const { id, signal } = pending[i]!;
        try {
          if (
            signal.kind === "abort" ||
            signal.kind === "client_result" ||
            (!signal.text?.trim() && !signal.request?.attachments?.length && !signal.request?.approval)
          ) {
            await signals.acknowledge(runId, id, { kind: "dropped" });
            continue;
          }
          const dedupKey = `signal-replay:${runId}:${id}`;
          let outcome: SignalReplayOutcome;
          let turnRequest: TurnRequest | undefined;
          if (signal.request) {
            const {
              approval,
              redeliveryKey: _redeliveryKey,
              clientTools: _clientTools,
              desktopClientId: _desktopClientId,
              ...base
            } = signal.request;
            const prior = completed?.request;
            turnRequest = approval
              ? { ...base, approval, async: true }
              : {
                  ...base,
                  ...(base.model === undefined && prior?.model !== undefined ? { model: prior.model } : {}),
                  ...(base.thinkingLevel === undefined && prior?.thinkingLevel !== undefined
                    ? { thinkingLevel: prior.thinkingLevel }
                    : {}),
                  ...(base.fastMode === undefined && prior?.fastMode !== undefined ? { fastMode: prior.fastMode } : {}),
                  ...(base.timezone === undefined && prior?.timezone !== undefined ? { timezone: prior.timezone } : {}),
                  async: true,
                  idempotencyKey: dedupKey,
                };
          } else if (completed && !isSubagentThreadRef(completed.sessionId) && signal.text?.trim()) {
            const {
              attachments: _attachments,
              displayText: _display,
              envelopeWrapped: _wrapped,
              typedOn: _typedOn,
              ...base
            } = replayableRequest(completed.request);
            turnRequest = {
              ...base,
              text: signal.text,
              origin: withMessageId(completed.request.origin, false, true),
              async: true,
              idempotencyKey: dedupKey,
            };
          }
          if (turnRequest) {
            let replayed = await app.turn(turnRequest, { signalDedupKey: dedupKey });
            if (replayed.refusalKind === "project_version_changed")
              replayed = await app.turn(turnRequest, { signalDedupKey: dedupKey });
            if (replayed.refusalKind === "project_version_changed") {
              for (let j = i; j < pending.length; j++) deferred.set(pending[j]!.id, "project_version_changed");
              console.warn(
                `[signals] orphaned ${signal.kind} ${id} for run ${runId} deferred (project_version_changed)`,
              );
              break;
            }
            if (!turnRequest.approval && replayed.status === "pending_approval") {
              deferred.set(id, "pending_approval");
              console.warn(`[signals] orphaned ${signal.kind} ${id} for run ${runId} deferred (pending_approval)`);
              continue;
            }
            if (replayed.status === "queued") {
              outcome = { kind: "replayed", ...(replayed.runId ? { runId: replayed.runId } : {}) };
            } else {
              outcome = { kind: "result", result: replayed };
              console.warn(
                `[signals] orphaned ${signal.kind} for run ${runId} not replayed (${replayed.status}): ${replayed.reason ?? ""}`,
              );
            }
          } else if (completed && isSubagentThreadRef(completed.sessionId) && signal.text?.trim()) {
            const {
              approval: _approval,
              attachments: _attachments,
              displayText: _display,
              clientTools: _clientTools,
              desktopClientId: _desktopClientId,
              ...request
            } = completed.request;
            const { run } = await deps.runs.enqueue({
              sessionId: completed.sessionId,
              request: {
                ...request,
                text: signal.text,
                origin: sessionTurnOrigin(
                  completed.request.origin?.kind === "automation" ? completed.request.origin : undefined,
                  signal.text,
                ),
              },
              dedupKey,
              maxAttempts: deps.maxAttempts,
            });
            outcome = { kind: "replayed", runId: run.id };
          } else {
            console.warn(
              `[signals] orphaned requestless ${signal.kind} for missing run ${runId} dropped: ${signal.text?.slice(0, 120) ?? ""}`,
            );
            outcome = { kind: "dropped" };
          }
          await signals.acknowledge(runId, id, outcome);
        } catch (error) {
          errors.set(id, error);
          console.warn(`[signals] orphaned ${signal.kind} ${id} for run ${runId} replay failed: ${errMessage(error)}`);
        }
      }
      return { errors, deferred };
    });
  }

  return {
    recordAudit,
    recordError,
    adminBase,
    adminLink,
    directoryMember: (principalId: string) => app.directoryMember(principalId),
    directoryMembersFor: (principalIds: readonly string[]) => app.directoryMembersFor(principalIds),
    withAdminLink,
    resolveReachTargetFor,
    approvalRecordIsCurrent,
    currentApprovals,
    approvalsRaisedUnder,
    approvalResumable,
    approvalVisibleToViewer,
    pendingApprovalForSession,
    approvalsAwaitingDecision,
    pendingApprovalResultForThread,
    awaitRun,
    mayUseSharedScope,
    viewerMayUseRun,
    runsVisibleTo,
    memberViews,
    managedGroupMembership,
    managedGroupMemberships,
    authorizesAudienceScope,
    authorizesInternalRoom,
    hasAttestedInternalActor,
    isPrivateWebRoomSession,
    roomAudience,
    roomAudienceSets,
    canReadRoomSession,
    grantsReachRoom,
    filterRoomAudienceSessions,
    sessionAudienceFor,
    sessionsForViewer,
    scopesForViewer,
    sessionForViewer,
    contextsFor,
    filesForViewer,
    sharedRefsForViewer,
    currentResourceScopesForViewer,
    canUseContext,
    principalCanAccessCurrentScope,
    principalCanWriteScope,
    canContinueOnWeb,
    mayWriteSession,
    principalCanManageScope,
    membershipControlsScope,
    authorizesCapabilityScope,
    principalManagesArtifactHome,
    rulesForRequest,
    artifactAuthor,
    administersScope,
    canManageSkill,
    manageableSkills,
    republishIfShared,
    effectiveAppPermission,
    artifactGrantPermission,
    principalCanReadApp,
    principalGitPermission,
    belongsToScopes,
    canReadScopes,
    appPermissions,
    refreshSurfaceDirectory,
    ownedSignalRun,
    resolveSteeredSignal,
    resolveDedupedSteer,
    replayOrphanedRunSignals,
    steerRun,
  };
}

export type AppHelpers = ReturnType<typeof createAppHelpers>;
