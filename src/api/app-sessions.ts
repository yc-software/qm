import { isSideChatAnchor } from "../sessions/side-chat.ts";
import { composeSoul } from "../resolution/resolution-service.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import { selfReadAudience } from "../auth/self-read-audience.ts";
import { loadsScopeContext } from "../resolution/context-filter.ts";
import { createCurrentScopeMembers } from "../resolution/scope-membership.ts";
import { notifyAppShared } from "../deploy/share-notice.ts";
import { appShareScope } from "../deploy/email-access.ts";
import { DeployAccessError } from "../deploy/deploy-service.ts";
import { isSubagentThreadRef, workingSessionThreadRefs } from "../sessions/session-syscalls.ts";
import { isSharedChatScope } from "../sessions/shared-chat.ts";
import { sessionVisibleTo } from "../sessions/session-rows.ts";
import type { ParticipantPageQuery, SessionSearchRoom, ToolStep } from "../sessions/session-store.ts";
import type { Grant, ScopeId, Session } from "../types.ts";
import type { ByteRange } from "../files/durable-byte-store.ts";
import { isUserItem, type Item, messageTs, placedSeq, proseText } from "../sessions/items.ts";
import { orgId as orgIdOf } from "../config.ts";
import { actsAsScope, canonicalScopeId, isSystemActor, parseScopeId, scopeId } from "../types.ts";
import { accountOf } from "../surfaces/contract.ts";
import { ambientTenant, type Tenant } from "../tenants/context.ts";
import { claimThenBind } from "../tenants/claim.ts";
import { reportFailure } from "../util/errors.ts";
import { fileArtifactId, artifactPath, type FileArtifact } from "../files/file-artifact-store.ts";
import { windowedTranscript, type SessionOrigin } from "../sessions/session-store.ts";
import { createTranscriptSource } from "../sessions/transcript-source.ts";
import { cancelGoal, goalCancelledItem, openGoal, resumeGoal } from "../agent/goal.ts";
import { goalView } from "../runs/turn-stream.ts";
import { SEARCH_HIT_LIMIT, searchSnippet, searchTerms } from "../sessions/entry-search.ts";
import { supportsProcessSessions } from "../sandbox/sandbox.ts";
import { ProcessSessionGoneError } from "../sandbox/exec-process-session.ts";
import { cronIsActive, cronTiedTo } from "../cron/cron-store.ts";
import { cronRef, deployRef, encodeRef, fileRef, parseRef, skillRef } from "../acl/resource-ref.ts";
import { personKey, samePerson } from "../directory/person.ts";
import { AdminError } from "../admin/admin-service.ts";
import { swallowAs } from "../util/errors.ts";
import { waitForNoRunningRun, type Run } from "../runs/run-store.ts";
import { carriesPersonAuthority, type ArtifactHome } from "./artifact-share.ts";
import { randomUUID } from "node:crypto";
import { isOpenScopeMember } from "../resolution/sharing-access.ts";
import { MAX_ATTACHMENT_BYTES, mimeFromName, safeAttachmentName } from "../core/attachments.ts";
import { projectIdFromGroupRef, projectScopeId } from "../projects/project-store.ts";

import type { App, AppDeps } from "./app-types.ts";
import {
  SideChatAnchorError,
  SoulUpdateDeniedError,
  SoulVersionConflictError,
  toFileItem,
  type ScopeApp,
  type ScopePinResult,
  type ScopePinsView,
  type SessionPinView,
  type SessionSearchHit,
} from "./app-types.ts";
import type { AppHelpers } from "./app-helpers.ts";

const MAX_SESSION_PINS = 50;
const MAX_PIN_TEXT_CHARS = 2000;
const PIN_PREVIEW_CHARS = 240;
const ENTRIES_PER_TURN_ESTIMATE = 40;
const TAIL_WINDOW_ENTRY_CAP = 2000;

interface TranscriptWindow {
  tailTurns?: number;
  sinceSeq?: number;
  beforeSeq?: number;
}

function tailWindowLimit(window?: TranscriptWindow): number | undefined {
  if (window?.tailTurns === undefined || window.sinceSeq !== undefined) return undefined;
  return Math.min(window.tailTurns * ENTRIES_PER_TURN_ESTIMATE, TAIL_WINDOW_ENTRY_CAP);
}

function coversTailWindow(items: readonly Item[], tailTurns: number): boolean {
  return items.filter(isUserItem).length >= tailTurns;
}

const GOAL_CANCEL_WAIT_MS = 30_000;

const MAX_LISTED_CHILDREN = 500;

export function createSessionMethods(
  deps: AppDeps,
  h: AppHelpers,
): Pick<
  App,
  | "getSession"
  | "getSessionForViewer"
  | "canViewSessionSnapshot"
  | "getSessionItemForViewer"
  | "pinConversationItem"
  | "listConversationPins"
  | "unpinConversationItem"
  | "listFilesForViewer"
  | "uploadFileForViewer"
  | "fileForViewer"
  | "openFileForViewer"
  | "fileOpenerForViewer"
  | "listSessions"
  | "listSessionPage"
  | "sessionChildren"
  | "sideChats"
  | "expandSideChat"
  | "sessionRow"
  | "searchSessions"
  | "sessionBackground"
  | "readSessionBackgroundOutput"
  | "listContexts"
  | "listProjects"
  | "createProject"
  | "addProjectMember"
  | "removeProjectMember"
  | "renameProject"
  | "setProjectIcon"
  | "setProjectSlackChannel"
  | "listScopeResources"
  | "managesScope"
  | "isOpenScopeMember"
  | "isCurrentSharedScopeMember"
  | "currentScopeMembers"
  | "membershipControlsScope"
  | "roomAudience"
  | "canReadRoomSession"
  | "authorizesCapabilityScope"
  | "authorizesAudienceScope"
  | "updateSession"
  | "listScopePins"
  | "listScopePinsBatch"
  | "pinScopeSession"
  | "unpinScopeSession"
  | "detachSession"
  | "cancelSessionGoal"
  | "resumeSessionGoal"
  | "regenerateTitle"
  | "suggestNextPrompt"
  | "spawnSession"
  | "deleteSession"
  | "discardSession"
  | "deleteEphemeralSession"
  | "purgeExpiredEphemeralSessions"
  | "forkSession"
  | "grant"
  | "revokeGrant"
  | "grantees"
  | "promoteSkill"
  | "belongsToScope"
  | "belongsToScopes"
  | "isOrgAdmin"
  | "canManageArtifactHome"
  | "artifactGrantPermission"
  | "getArtifactHome"
  | "moveArtifactHome"
  | "getSoul"
  | "updateSoul"
> {
  const {
    authorizesAudienceScope,
    isPrivateWebRoomSession,
    roomAudience,
    roomAudienceSets,
    canReadRoomSession,
    grantsReachRoom,
    filterRoomAudienceSessions,
    sessionAudienceFor,
    sessionsForViewer,
    sessionForViewer,
    mayWriteSession,
    managedGroupMemberships,
    filesForViewer,
    canUseContext,
    currentResourceScopesForViewer,
    contextsFor,
    projectsForViewer,
    projectView,
    reconcileProjectMembers,
    syncProjectChannelRoster,
    currentApprovals,
    principalCanAccessCurrentScope,
    principalCanWriteScope,
    canContinueOnWeb,
    belongsToScopes,
    appPermissions,
    principalCanManageScope,
    membershipControlsScope,
    authorizesCapabilityScope,
    principalManagesArtifactHome,
    artifactAuthor,
  } = h;
  const transcripts = createTranscriptSource(deps.sessions);
  const fireOrigins: ReadonlySet<SessionOrigin> = new Set(["cron", "webhook", "monitor", "loop"]);
  const validPinScope = (raw: string): ScopeId | null => {
    const trimmed = raw.trim();
    const sep = trimmed.indexOf(":");
    if (sep <= 0 || sep === trimmed.length - 1) return null;
    const { kind } = parseScopeId(trimmed as ScopeId);
    if (!kind) return null;
    const canonical = canonicalScopeId(trimmed as ScopeId);
    if (kind === "org" && canonical !== scopeId("org", orgIdOf())) return null;
    return canonical;
  };
  const readablePinScopes = async (
    tenant: Tenant,
    viewer: Pick<CapabilityClaims, "actorId" | "botActor"> | CapabilityClaims,
    scopes: readonly ScopeId[],
  ): Promise<ScopeId[]> => {
    const { actorId } = viewer;
    const isCap = "scopeId" in viewer;
    const ownPrivate = !isCap || selfReadAudience(viewer, actorId).inOwnPrivate;
    const systemActor = isCap && isSystemActor(actorId);
    const orgScope = scopeId("org", orgIdOf());
    const internal = deps.identity.isInternal(deps.identity.classify(actorId));
    const personaIds: string[] = [];
    const otherScopes: ScopeId[] = [];
    const allowed = new Set<ScopeId>();
    for (const scope of scopes) {
      const { kind, ref } = parseScopeId(scope);
      if (kind === "personal" && !ownPrivate) continue;
      if (systemActor) {
        if (actsAsScope(actorId, scope)) allowed.add(scope);
        continue;
      }
      if (actsAsScope(actorId, scope)) {
        allowed.add(scope);
        continue;
      }
      if (kind === "personal") {
        if (samePerson(ref, actorId)) allowed.add(scope);
        continue;
      }
      if (kind === "org") {
        if (scope === orgScope && internal) allowed.add(scope);
        continue;
      }
      if (kind === "persona") {
        personaIds.push(ref);
        continue;
      }
      otherScopes.push(scope);
    }
    const [personaRoles, groupAccess] = await Promise.all([
      (async () =>
        personaIds.length && deps.personas && (await deps.personas.enabledFor(actorId))
          ? deps.personas.roles(actorId)
          : new Map<string, string>())(),
      otherScopes.length ? belongsToScopes(tenant, actorId, otherScopes) : Promise.resolve(new Map<ScopeId, boolean>()),
    ]);
    for (const id of personaIds) {
      if (personaRoles.has(id)) allowed.add(scopeId("persona", id));
    }
    for (const scope of otherScopes) {
      if (groupAccess.get(scope) === true) allowed.add(scope);
    }
    return scopes.filter((scope) => allowed.has(scope));
  };
  const canReadPinScope = async (
    tenant: Tenant,
    viewer: Pick<CapabilityClaims, "actorId" | "botActor"> | CapabilityClaims,
    scope: ScopeId,
  ): Promise<boolean> => (await readablePinScopes(tenant, viewer, [scope])).length > 0;
  const canWritePinScope = async (
    viewer: Pick<CapabilityClaims, "actorId" | "botActor"> | CapabilityClaims,
    scope: ScopeId,
  ): Promise<boolean> => {
    const { actorId } = viewer;
    if ("scopeId" in viewer) {
      if (viewer.botActor === true) return false;
      if (!carriesPersonAuthority(viewer) && !actsAsScope(actorId, scope)) return false;
    }
    if (actsAsScope(actorId, scope)) return true;
    const { kind } = parseScopeId(scope);
    if (kind === "org") return scope === scopeId("org", orgIdOf()) && (await deps.isOrgAdmin?.(actorId)) === true;
    if (kind === "persona" && (!deps.personas || !(await deps.personas.enabledFor(actorId)))) return false;
    return principalCanWriteScope(actorId, scope);
  };
  const pinnedSessionsForViewer = async (
    tenant: Tenant,
    scopes: readonly ScopeId[],
    viewer: Pick<CapabilityClaims, "actorId" | "botActor"> | CapabilityClaims,
    audience: NonNullable<Awaited<ReturnType<typeof sessionAudienceFor>>>,
  ): Promise<Map<ScopeId, Session[]>> => {
    const raw = await deps.sessions.listPinnedSessions(tenant, scopes, viewer.actorId, {
      shared: !audience.inOwnPrivate,
      botActor: viewer.botActor,
    });
    const all = [...raw.values()].flat();
    if (!all.length) return new Map();
    const allowed = await managedGroupMemberships(
      all.map((row) => row.scopeId),
      viewer.actorId,
    );
    const unique = [
      ...new Map(
        all
          .filter(
            (row) =>
              sessionVisibleTo(viewer, row) &&
              !isPrivateWebRoomSession(row, audience) &&
              allowed.get(row.scopeId) !== false,
          )
          .map((row) => [row.id, row]),
      ).values(),
    ];
    const visible = await filterRoomAudienceSessions(unique, audience);
    if (!visible.length) return new Map();
    const decorated = new Map((await decorateSessions(viewer.actorId, visible)).map((row) => [row.id, row]));
    const out = new Map<ScopeId, Session[]>();
    for (const [scope, list] of raw) {
      const rows = list.flatMap((row) => decorated.get(row.id) ?? []);
      if (rows.length) out.set(scope, rows);
    }
    return out;
  };
  const allowedInRoomAudience = async (
    session: Session,
    audience: NonNullable<Awaited<ReturnType<typeof sessionAudienceFor>>>,
  ): Promise<boolean> =>
    Boolean(session.origin && fireOrigins.has(session.origin)) ||
    (await filterRoomAudienceSessions([session], audience)).length > 0;
  const fileArtifactForViewer = async (
    tenant: Tenant,
    id: string,
    principalId: string,
    ownScopeBotWork: boolean,
    capability?: CapabilityClaims | null,
    cached?: {
      roomAuthorized?: () => Promise<boolean>;
      roomAudience?: () => Promise<{ internalRoom: boolean; audienceSets: Set<ScopeId>[] }>;
      myScopes?: () => Promise<ScopeId[]>;
      artifact?: (fileId: string) => Promise<FileArtifact | null>;
      grants?: (art: FileArtifact) => Promise<Grant[]>;
    },
  ) => {
    const { inOwnPrivate, roomScope } = selfReadAudience(capability, principalId);
    if (!inOwnPrivate) {
      if (!roomScope) return null;
      const ok = await (cached?.roomAuthorized
        ? cached.roomAuthorized()
        : authorizesAudienceScope(capability!, roomScope));
      if (!ok) return null;
    }
    const art = await (cached?.artifact ? cached.artifact(id) : deps.files.get(id));
    if (!art || !loadsScopeContext(principalId, art.ownerScopeId, ownScopeBotWork)) return null;
    let grants: Grant[] | undefined;
    const loadGrants = async () =>
      (grants ??= cached?.grants
        ? await cached.grants(art)
        : await deps.acl.grantsFor(tenant, art.ownerScopeId, art.id));
    if (!inOwnPrivate) {
      if (art.ownerScopeId === roomScope) return art;
      const resolved = await (cached?.roomAudience ? cached.roomAudience() : roomAudienceSets(capability!));
      if (resolved.internalRoom && art.ownerScopeId === scopeId("org", orgIdOf())) return art;
      return grantsReachRoom(
        art.ownerScopeId,
        await loadGrants(),
        roomScope!,
        resolved.internalRoom,
        resolved.audienceSets,
      )
        ? art
        : null;
    }
    const myScopes = await (cached?.myScopes
      ? cached.myScopes()
      : currentResourceScopesForViewer(principalId, ownScopeBotWork));
    if (myScopes.includes(art.ownerScopeId)) return art;
    return (await loadGrants()).some((g) => myScopes.includes(g.granteeScopeId)) ? art : null;
  };
  const openArtifact = async (
    art: NonNullable<Awaited<ReturnType<typeof fileArtifactForViewer>>>,
    pickRange?: (sizeBytes: number) => ByteRange | undefined,
  ) => {
    const range = pickRange?.(art.sizeBytes);
    const opened = deps.files.openArtifact
      ? await deps.files.openArtifact(art, range)
      : await deps.files.open(art.id, range);
    if (!opened) return null;
    return {
      name: art.name,
      mimetype: art.mimetype,
      sizeBytes: opened.sizeBytes,
      stream: opened.stream,
      ...(range ? { range } : {}),
    };
  };
  const accessibleFireSession = async (
    sessionId: string,
    principalId: string,
    fireScope: "accessible" | ScopeId,
  ): Promise<Session | null> => {
    const session = await deps.sessions.get(sessionId);
    if (!session?.origin || !fireOrigins.has(session.origin)) return null;
    if (fireScope !== "accessible" && session.scopeId !== fireScope) return null;
    return (await canUseContext(principalId, session.scopeId)) ? session : null;
  };
  const pinView = (
    rec: { id: string; text?: string; entrySeq?: number; addedBy: string; createdAt: number },
    item?: Item,
  ): SessionPinView => {
    const preview = item ? proseText(item) : null;
    return {
      id: rec.id,
      ...(rec.text ? { text: rec.text } : {}),
      ...(rec.entrySeq !== undefined ? { entrySeq: rec.entrySeq } : {}),
      ...(preview ? { preview: preview.slice(0, PIN_PREVIEW_CHARS) } : {}),
      addedBy: rec.addedBy,
      createdAt: rec.createdAt,
    };
  };

  const decoratedPins = async (
    pins: readonly { id: string; text?: string; entrySeq?: number; addedBy: string; createdAt: number }[],
    visibleToReader: readonly Item[],
    resolveMissing: (seqs: number[]) => Promise<Item[]>,
  ): Promise<SessionPinView[]> => {
    if (!pins.length) return [];
    const bySeq = new Map(visibleToReader.map((e) => [e.seq, e]));
    const missing = [
      ...new Set(pins.flatMap((p) => (p.entrySeq !== undefined && !bySeq.has(p.entrySeq) ? [p.entrySeq] : []))),
    ];
    if (missing.length) for (const item of await resolveMissing(missing)) bySeq.set(item.seq, item);
    return pins.map((p) => pinView(p, p.entrySeq !== undefined ? bySeq.get(p.entrySeq) : undefined));
  };

  const storedItemsAt = (sessionId: string, seqs: number[]) => deps.sessions.getItems(sessionId, { seqs });

  const viewerStoredItemsAt = async (sessionId: string, principalId: string, seqs: number[]) => {
    if (!(await deps.sessions.participantsOf(sessionId)).some((id) => samePerson(id, principalId))) return [];
    return storedItemsAt(sessionId, seqs);
  };

  const viewerItemAt = async (sessionId: string, principalId: string, seq: number) => {
    const latest = await deps.sessions.latestItemSeq(sessionId);
    if (seq > latest) return undefined;
    let scoped = (await transcripts.forViewer(sessionId, principalId, { limit: latest - seq + 1 })).items;
    if (scoped.length && scoped[0]!.seq > seq) {
      scoped = (await transcripts.forViewer(sessionId, principalId)).items;
    }
    return scoped.find((e) => e.seq === seq) ?? (await viewerStoredItemsAt(sessionId, principalId, [seq]))[0];
  };

  const renderedItemAt = async (sessionId: string, seq: number) => {
    const latest = await deps.sessions.latestItemSeq(sessionId);
    if (seq > latest) return undefined;
    let scoped = (await transcripts.forRender(sessionId, { limit: latest - seq + 1 })).items;
    if (scoped.length && scoped[0]!.seq > seq) scoped = (await transcripts.forRender(sessionId)).items;
    return scoped.find((e) => e.seq === seq) ?? (await deps.sessions.getItem(sessionId, seq));
  };

  const slackDmChannel = (session: { surface?: string; threadRef: string }): string | null => {
    if (session.surface !== "slack" || !session.threadRef.startsWith("dm:")) return null;
    return session.threadRef.split(":")[1] || null;
  };

  const mirrorNativePin = async (
    session: Pick<Session, "id" | "surface" | "threadRef" | "surfaceBinding">,
    pinId: string,
    entrySeq: number | undefined,
    remove: boolean,
  ): Promise<void> => {
    if (entrySeq === undefined || !deps.deliveries) return;
    const channel = slackDmChannel(session);
    if (!channel) return;
    const item = await renderedItemAt(session.id, entrySeq);
    const ts = item && messageTs(item);
    if (!ts) return;
    await deps.deliveries.enqueue({
      destination: {
        type: "slack",
        target: channel,
        ...(session.surfaceBinding ? { account: accountOf(session.surfaceBinding) } : {}),
        pin: { messageTs: ts, ...(remove ? { remove: true } : {}) },
      },
      text: "",
      idempotencyKey: `session-pin:${pinId}:${remove ? "remove" : "add"}`,
    });
  };

  const titleSearchHits = async (
    principalId: string,
    query: string,
    capped: number,
    botActor: boolean | undefined,
    room?: SessionSearchRoom,
    shared = false,
  ): Promise<SessionSearchHit[]> => {
    const matches = await deps.sessions.searchSessionTitles(principalId, query, capped, botActor, room, shared);
    if (!matches.length) return [];
    const allowed = await managedGroupMemberships(
      matches.map((s) => s.scopeId),
      principalId,
    );
    return matches
      .filter((s) => allowed.get(s.scopeId) !== false)
      .map((s) => ({
        sessionId: s.id,
        title: s.title ?? null,
        scopeId: s.scopeId,
        ...(s.channelName ? { channelName: s.channelName } : {}),
        ...(s.surface ? { surface: s.surface } : {}),
        seq: 0,
        entryType: "title",
        snippet: s.title ?? s.id,
        createdAt: s.lastActivityAt ?? s.createdAt,
        ...(s.archived ? { archived: true } : {}),
      }));
  };

  const ownRunState = (run: Run | undefined) =>
    run ? { working: true as const, workingSince: run.startedAt ?? run.createdAt, workingRun: run.id } : {};

  async function decorateSessions(principalId: string, rows: Session[]): Promise<Session[]> {
    const all = rows.map(withoutStoredFacts);
    const visibleById = new Map(all.map((session) => [session.id, session]));
    const roots = all.map((session) => session.id);
    const descendants = roots.length ? await deps.sessions.descendantsOf(roots) : [];
    const descendantIds = new Set(descendants.map((d) => d.id));
    const approvalIds = [...visibleById.keys(), ...descendantIds];
    const approvals = approvalIds.length
      ? await deps.approvals?.selectEntries({ where: { field: "sessionId", anyOfFold: approvalIds } })
      : [];
    const records = (approvals ?? []).map(([, record]) => record);
    const below = [...new Set(records.map((record) => record.sessionId))].filter(
      (id) => descendantIds.has(id) && !visibleById.has(id),
    );
    const sessionOf = new Map(
      [...all, ...(below.length ? await deps.sessions.getMany({ ids: below, threadRefs: [] }) : [])].map(
        (session) => [session.id, session] as const,
      ),
    );
    const approvalRows = (
      await currentApprovals(
        records.flatMap((record) => {
          const session = sessionOf.get(record.sessionId);
          return session ? [{ record, session }] : [];
        }),
      )
    ).map(({ record }) => record);
    const waiting = new Set(approvalRows.filter((r) => r.blocksInput !== false).map((r) => r.sessionId));
    const workingThreadRefs = await workingSessionThreadRefs(deps.sessions, deps.runs, waiting);
    const sharedAccess = new Map<string, Promise<boolean>>(
      all
        .flatMap((s) => {
          if (isSharedChatScope(s.scopeId))
            return [isSubagentThreadRef(s.threadRef) ? `subagent ${s.scopeId}` : s.scopeId];
          const { kind, ref } = parseScopeId(s.scopeId);
          return kind === "group" && projectIdFromGroupRef(ref) ? [s.scopeId] : [];
        })
        .map((key) => [key, Promise.resolve(true)]),
    );
    const sessions = await Promise.all(
      all
        .filter(
          (s) =>
            s.hasEntries !== false ||
            Boolean(s.title?.trim()) ||
            workingThreadRefs.has(s.threadRef) ||
            waiting.has(s.id),
        )
        .map(async ({ hasEntries: _hasEntries, ...s }) => ({
          ...s,
          canContinue: await canContinueOnWeb(principalId, s, sharedAccess),
        })),
    );
    const now = Date.now();
    const jobCounts = new Map<string, number>();
    for (const rec of (await deps.processes?.listLive(now)) ?? []) {
      if (rec.kind !== "background" || !rec.sessionRef) continue;
      jobCounts.set(rec.sessionRef, (jobCounts.get(rec.sessionRef) ?? 0) + 1);
    }
    const watchCounts = new Map<string, number>();
    for (const m of (await deps.monitors?.enabled()) ?? []) {
      if (m.expiresAt <= now) continue;
      watchCounts.set(m.threadRef, (watchCounts.get(m.threadRef) ?? 0) + 1);
    }
    const cronCounts = new Map<string, number>();
    for (const c of await deps.crons.list()) {
      if (!cronIsActive(c)) continue;
      for (const ref of new Set([c.destination?.target, c.sessionRef])) {
        if (ref) cronCounts.set(ref, (cronCounts.get(ref) ?? 0) + 1);
      }
    }
    const working = sessions.filter((s) => workingThreadRefs.has(s.threadRef));
    const idleChildren = sessions.filter(
      (s) => s.parentSessionId && !workingThreadRefs.has(s.threadRef) && !waiting.has(s.id),
    );
    const [failedChildren, sessionGoals, currentRuns] = await Promise.all([
      deps.sessions.endedInFailure(idleChildren.map((s) => s.id)),
      deps.sessions.goals(working.map((s) => s.id)),
      deps.runs.activeForThreads(working.map((s) => s.threadRef)),
    ]);
    const goals = new Map<
      string,
      { objective: string; activeMs: number; runningSince?: number; floor?: Record<string, number> }
    >();
    for (const s of working) {
      const goal = openGoal(sessionGoals.get(s.id));
      if (!goal) continue;
      const runningSince = currentRuns.get(s.threadRef)?.startedAt ?? undefined;
      if (goal.status === "active")
        goals.set(s.id, {
          objective: goal.objective,
          activeMs: goal.activeMs ?? 0,
          ...(runningSince ? { runningSince: Math.max(runningSince, goal.activeSince ?? goal.createdAt) } : {}),
          ...(goal.floor ? { floor: { ...goal.floor } } : {}),
        });
    }
    const childRuns = working.flatMap((s) => {
      const run = s.parentSessionId ? currentRuns.get(s.threadRef) : undefined;
      return run ? [{ id: s.id, run }] : [];
    });
    const steps = childRuns.length
      ? await deps.sessions
          .latestToolSteps(childRuns.map(({ run }) => run.id))
          .catch(swallowAs("app sessions: subagent purposes", new Map<string, ToolStep>()))
      : new Map<string, ToolStep>();
    const workingChildren = new Map(
      childRuns.map(({ id, run }) => {
        const purpose = steps.get(run.id.toLowerCase())?.purpose;
        return [id, { ...ownRunState(run), ...(purpose ? { purpose } : {}) }];
      }),
    );
    const subagents = new Map<string, { running: number; waiting: number }>();
    for (const d of descendants) {
      const isWaiting = waiting.has(d.id);
      if (!isWaiting && !workingThreadRefs.has(d.threadRef)) continue;
      const counts = subagents.get(d.rootId) ?? { running: 0, waiting: 0 };
      counts[isWaiting ? "waiting" : "running"]++;
      subagents.set(d.rootId, counts);
    }
    if (
      subagents.size === 0 &&
      workingThreadRefs.size === 0 &&
      waiting.size === 0 &&
      failedChildren.size === 0 &&
      jobCounts.size === 0 &&
      watchCounts.size === 0 &&
      cronCounts.size === 0
    )
      return sessions;
    return sessions.map((s) => ({
      ...s,
      ...(workingThreadRefs.has(s.threadRef) ? { working: true } : {}),
      ...(waiting.has(s.id) ? { awaitingInput: true } : {}),
      ...(failedChildren.has(s.id) ? { lastTurnFailed: true } : {}),
      ...(jobCounts.has(s.threadRef) ? { backgroundJobs: jobCounts.get(s.threadRef)! } : {}),
      ...(watchCounts.has(s.threadRef) ? { watches: watchCounts.get(s.threadRef)! } : {}),
      ...(cronCounts.has(s.threadRef) ? { crons: cronCounts.get(s.threadRef)! } : {}),
      ...(goals.has(s.id) ? { goal: goals.get(s.id)! } : {}),
      ...workingChildren.get(s.id),
      ...(subagents.has(s.id) ? { subagents: subagents.get(s.id)! } : {}),
    }));
  }

  async function purgeSession(tenant: Tenant, sessionId: string, threadRef: string): Promise<void> {
    await deps.promptSnapshots?.delete(sessionId);
    const deletedRuns = await deps.runs.deleteByThread(tenant, threadRef);
    if (deletedRuns.length) await deps.runActivity?.deleteForRuns(tenant, deletedRuns);
    await deps.sessions.deleteSession(sessionId);
  }

  return {
    async getSession(sessionId, window) {
      const session = await deps.sessions.get(sessionId);
      if (!session) return null;
      let limit = tailWindowLimit(window);
      const [initialRead, pinRecords] = await Promise.all([
        transcripts.forRender(sessionId, { limit, beforeSeq: window?.beforeSeq, sinceSeq: window?.sinceSeq }),
        deps.sessions.listPins(sessionId),
      ]);
      let read = initialRead;
      let all = read.items;
      while (limit !== undefined && read.earlier > 0 && !coversTailWindow(all, window!.tailTurns!)) {
        limit *= 2;
        read = await transcripts.forRender(sessionId, { limit, beforeSeq: window?.beforeSeq });
        all = read.items;
      }
      const w = windowedTranscript(all, window);
      const earlier = w.earlier + read.earlier;
      const pins = await decoratedPins(pinRecords, all, (seqs) => storedItemsAt(sessionId, seqs));
      return {
        session,
        items: w.items,
        ...(earlier > 0 ? { earlierItems: earlier } : {}),
        ...(pins.length ? { pins } : {}),
      };
    },

    async canViewSessionSnapshot(sessionId, principalId) {
      return !!(await sessionForViewer(sessionId, principalId));
    },

    async getSessionForViewer(sessionId, viewer, window) {
      const principalId = viewer.actorId;
      const audience = await sessionAudienceFor(viewer);
      if (!audience) return null;
      if (audience.onlySessionId && sessionId !== audience.onlySessionId) return null;
      let fireScope: "accessible" | ScopeId | undefined;
      if ("scopeId" in viewer) fireScope = audience.inOwnPrivate ? "accessible" : audience.roomScope!;
      const participantSession = await sessionForViewer(sessionId, principalId, !audience.inOwnPrivate);
      const found =
        participantSession ?? (fireScope ? await accessibleFireSession(sessionId, principalId, fireScope) : null);
      if (!found || !sessionVisibleTo(viewer, found) || isPrivateWebRoomSession(found, audience)) return null;
      if (!audience.inOwnPrivate && found.scopeId !== audience.roomScope) return null;
      if (!(await allowedInRoomAudience(found, audience))) return null;
      const readTranscript = (opts: { limit?: number; beforeSeq?: number; sinceSeq?: number }) =>
        participantSession
          ? transcripts.forViewer(sessionId, principalId, opts)
          : transcripts.forRender(sessionId, opts);
      let limit = tailWindowLimit(window);
      const [initialRead, pinRecords, goals, latestPromptAt, run] = await Promise.all([
        readTranscript({
          limit,
          beforeSeq: window?.beforeSeq,
          sinceSeq: window?.sinceSeq,
        }),
        deps.sessions.listPins(sessionId),
        deps.sessions.goals([sessionId]),
        participantSession && window?.beforeSeq === undefined
          ? deps.sessions.latestVisiblePromptAt(sessionId, principalId)
          : undefined,
        window?.beforeSeq === undefined ? deps.runs.activeForThread(found.threadRef) : undefined,
      ]);
      const session = {
        ...withoutStoredFacts(found),
        canContinue: participantSession ? await canContinueOnWeb(principalId, found) : false,
        ...ownRunState(run ?? undefined),
      };
      const goal = openGoal(goals.get(sessionId));
      const runtime = window?.beforeSeq === undefined ? found.runtime : undefined;
      let read = initialRead;
      let visible = read.items;
      while (limit !== undefined && read.earlier > 0 && !coversTailWindow(visible, window!.tailTurns!)) {
        limit *= 2;
        read = await readTranscript({ limit, beforeSeq: window?.beforeSeq });
        visible = read.items;
      }
      const w = windowedTranscript(visible, window);
      const earlier = w.earlier + read.earlier;
      const pins = participantSession
        ? await decoratedPins(pinRecords, visible, (seqs) => viewerStoredItemsAt(sessionId, principalId, seqs))
        : [];
      return {
        session,
        items: w.items,
        ...(latestPromptAt !== undefined ? { latestPromptAt } : {}),
        ...(earlier > 0 ? { earlierItems: earlier } : {}),
        ...(pins.length ? { pins } : {}),
        ...(goal ? { goal: goalView(goal) } : {}),
        ...(runtime ? { runtime } : {}),
      };
    },

    async pinConversationItem(threadRef, addedBy, pin) {
      const session = await deps.sessions.getByThread(threadRef);
      if (!session) return { error: "not_found" };
      const text = pin.text?.trim().slice(0, MAX_PIN_TEXT_CHARS);
      if (pin.entrySeq !== undefined) {
        const exists = (await viewerItemAt(session.id, addedBy, pin.entrySeq)) !== undefined;
        if (!exists) return { error: "bad_entry" };
      }
      const rec = await deps.sessions.addPin(
        session.id,
        {
          ...(text ? { text } : {}),
          ...(pin.entrySeq !== undefined ? { entrySeq: pin.entrySeq } : {}),
          addedBy,
        },
        MAX_SESSION_PINS,
      );
      if (!rec) return (await deps.sessions.get(session.id)) ? { error: "limit" } : { error: "not_found" };
      await mirrorNativePin(session, rec.id, rec.entrySeq, false);
      const pinned = rec.entrySeq !== undefined ? await viewerItemAt(session.id, addedBy, rec.entrySeq) : undefined;
      return { pin: pinView(rec, pinned) };
    },

    async listConversationPins(threadRef, reader) {
      const session = await deps.sessions.getByThread(threadRef);
      if (!session) return null;
      const pinRecords = await deps.sessions.listPins(session.id);
      if (!pinRecords.length) return [];
      const seqs = pinRecords.filter((p) => p.entrySeq !== undefined).map((p) => p.entrySeq!);
      const resolveMissing = (seqs: number[]) => viewerStoredItemsAt(session.id, reader, seqs);
      if (!seqs.length) return decoratedPins(pinRecords, [], resolveMissing);
      const latest = await deps.sessions.latestItemSeq(session.id);
      const minSeq = Math.min(...seqs);
      const visible = (await transcripts.forViewer(session.id, reader, { limit: Math.max(1, latest - minSeq + 1) }))
        .items;
      return decoratedPins(pinRecords, visible, resolveMissing);
    },

    async unpinConversationItem(threadRef, pinId) {
      const session = await deps.sessions.getByThread(threadRef);
      if (!session) return null;
      const rec = (await deps.sessions.listPins(session.id)).find((p) => p.id === pinId);
      const removed = await deps.sessions.removePin(session.id, pinId);
      if (removed && rec) await mirrorNativePin(session, rec.id, rec.entrySeq, true);
      return removed;
    },

    async getSessionItemForViewer(sessionId, principalId, seq) {
      if (!(await sessionForViewer(sessionId, principalId))) return null;
      const item = await viewerItemAt(sessionId, principalId, seq);
      return item ? { item } : null;
    },

    listFilesForViewer(tenant, principalId, opts, inScope, ownScopeBotWork, capability) {
      return filesForViewer(tenant, principalId, ownScopeBotWork === true, opts, inScope, capability);
    },

    async uploadFileForViewer(tenant, principalId, input) {
      const ownerScopeId = scopeId("personal", principalId);
      const createdInScope = input.scopeId ?? ownerScopeId;
      if (!(await canUseContext(principalId, createdInScope))) return null;
      const name = safeAttachmentName(input.name);
      const mimetype = (input.mimetype ?? mimeFromName(name)).split(";")[0]!.trim().toLowerCase() || mimeFromName(name);
      const id = fileArtifactId(`upload:${principalId}:${createdInScope}:${Date.now()}:${randomUUID()}`, "in", 0);
      const path = artifactPath(id, name);
      const { artifact } = await deps.files.put({
        id,
        ownerScopeId,
        createdBy: principalId,
        name,
        path,
        mimetype,
        data: input.data,
        direction: "in",
        createdInScope,
        maxBytes: MAX_ATTACHMENT_BYTES,
      });
      if (createdInScope !== ownerScopeId) {
        await deps.acl.grant(tenant, {
          ownerScopeId,
          ref: artifact.id,
          granteeScopeId: createdInScope,
          permission: "read",
          grantedBy: principalId,
        });
      }
      deps.auditLog?.record(tenant, {
        at: Date.now(),
        principalId,
        action: "file.upload",
        resource: path,
        scopeLabel: createdInScope,
      });
      return toFileItem(artifact);
    },

    async fileForViewer(tenant, id, principalId, ownScopeBotWork, capability) {
      const art = await fileArtifactForViewer(tenant, id, principalId, ownScopeBotWork, capability);
      return art ? toFileItem(art) : null;
    },

    openFileForViewer(tenant, id, principalId, ownScopeBotWork, pickRange, capability) {
      return this.fileOpenerForViewer(tenant, principalId, ownScopeBotWork, capability)(id, pickRange);
    },

    fileOpenerForViewer(tenant, principalId, ownScopeBotWork, capability, preloadIds, preloadedRoomAudience) {
      const { inOwnPrivate, roomScope } = selfReadAudience(capability, principalId);
      const orgScope = scopeId("org", orgIdOf());
      const batchSet = new Set(preloadIds);
      const batchIds = [...batchSet];
      let roomAuthorized: Promise<boolean> | undefined;
      let resolvedRoomAudience: Promise<{ internalRoom: boolean; audienceSets: Set<ScopeId>[] }> | undefined;
      let myScopes: Promise<ScopeId[]> | undefined;
      let preloaded: Promise<{ artifacts: Map<string, FileArtifact>; grants: Map<string, Grant[]> }> | undefined;
      const getRoomAudience = () =>
        (resolvedRoomAudience ??= preloadedRoomAudience ? preloadedRoomAudience() : roomAudienceSets(capability!));
      const grantKey = (ownerScopeId: ScopeId, ref: string) => `${ownerScopeId}\n${ref}`;
      const loadBatch = () =>
        (preloaded ??= (async () => {
          const [rows, resolved] = await Promise.all([
            deps.files.getMany
              ? deps.files.getMany(batchIds)
              : Promise.all(batchIds.map((fileId) => deps.files.get(fileId))).then((list) =>
                  list.filter((row): row is FileArtifact => row !== null),
                ),
            !inOwnPrivate && roomScope ? getRoomAudience() : Promise.resolve(null),
          ]);
          const artifacts = new Map(rows.map((row) => [row.id, row]));
          const grantResources = rows
            .filter(
              (row) =>
                loadsScopeContext(principalId, row.ownerScopeId, ownScopeBotWork) &&
                (inOwnPrivate ||
                  (row.ownerScopeId !== roomScope && !(resolved?.internalRoom && row.ownerScopeId === orgScope))),
            )
            .map((row) => ({ ownerScopeId: row.ownerScopeId, ref: row.id }));
          const allGrants = grantResources.length ? await deps.acl.find(tenant, { resources: grantResources }) : [];
          const grants = new Map<string, Grant[]>();
          for (const grant of allGrants) {
            const key = grantKey(grant.ownerScopeId, grant.ref);
            const list = grants.get(key);
            if (list) list.push(grant);
            else grants.set(key, [grant]);
          }
          return { artifacts, grants };
        })());
      const resolve = (id: string) => {
        const batch = (preloadIds?.length ?? 0) > 1 && batchSet.has(id);
        return fileArtifactForViewer(tenant, id, principalId, ownScopeBotWork, capability, {
          ...(!inOwnPrivate && roomScope
            ? {
                roomAuthorized: () => (roomAuthorized ??= authorizesAudienceScope(capability!, roomScope)),
                roomAudience: getRoomAudience,
              }
            : {}),
          myScopes: () => (myScopes ??= currentResourceScopesForViewer(principalId, ownScopeBotWork)),
          ...(batch
            ? {
                artifact: async (fileId) => (await loadBatch()).artifacts.get(fileId) ?? null,
                grants: async (file) => (await loadBatch()).grants.get(grantKey(file.ownerScopeId, file.id)) ?? [],
              }
            : {}),
        });
      };
      const open = async (id: string, pickRange?: (sizeBytes: number) => ByteRange | undefined) => {
        const art = await resolve(id);
        return art ? openArtifact(art, pickRange) : null;
      };
      return Object.assign(open, {
        canView: async (id: string) => (await resolve(id)) !== null,
      });
    },

    async listSessions(viewer) {
      return decorateSessions(viewer.actorId, await sessionsForViewer(viewer));
    },

    async listSessionPage(principalId, query) {
      const filter: ParticipantPageQuery = {
        limit: Math.max(1, Math.min(query.limit, 200)),
        archived: query.status === "archived",
        ...(query.before ? { before: query.before } : {}),
        ...(query.surface ? { surface: query.surface } : {}),
        ...(query.scopeId ? { scopeId: query.scopeId } : {}),
        ...(query.titleQuery ? { titleQuery: query.titleQuery } : {}),
      };
      if (query.status === "waiting") {
        const pending = ((await deps.approvals?.all()) ?? []).filter((record) => record.blocksInput !== false);
        filter.sessionIds = [...new Set(pending.map((record) => record.sessionId))];
      }
      const firstPage = !query.before && query.status !== "archived";
      const [page, pinned, archived] = await Promise.all([
        deps.sessions.listParticipantPage(principalId, {
          ...filter,
          ...(query.status === "archived" ? {} : { pinned: false }),
        }),
        firstPage ? deps.sessions.listParticipantPage(principalId, { ...filter, pinned: true, limit: 200 }) : null,
        firstPage ? deps.sessions.listParticipantPage(principalId, { ...filter, archived: true, limit: 1 }) : null,
      ]);
      const viewable = async (rows: Session[]) => {
        const allowed = await managedGroupMemberships(
          rows.map((row) => row.scopeId),
          principalId,
        );
        return rows.filter((row) => allowed.get(row.scopeId) !== false);
      };
      const rows = await viewable([...(pinned?.sessions ?? []), ...page.sessions]);
      let decorated = await decorateSessions(principalId, rows);
      if (query.status === "waiting") decorated = decorated.filter((s) => s.awaitingInput);
      const pinnedIds = new Set(pinned?.sessions.map((s) => s.id) ?? []);
      return {
        sessions: decorated.filter((s) => !pinnedIds.has(s.id)),
        ...(pinned ? { pinned: decorated.filter((s) => pinnedIds.has(s.id)) } : {}),
        ...(archived ? { hasArchived: archived.sessions.length > 0 } : {}),
        next: page.next,
      };
    },

    async sideChats(principalId, sessionId) {
      if (!(await sessionForViewer(sessionId, principalId))) return null;
      const rows = await deps.sessions.sideChatsOf(sessionId, principalId);
      const membership = await managedGroupMemberships(
        rows.map((row) => row.scopeId),
        principalId,
      );
      const sharedAccess = new Map<string, Promise<boolean>>();
      const visible = rows.filter((row) => membership.get(row.scopeId) !== false);
      const running = await deps.runs.activeForThreads(visible.map((row) => row.threadRef));
      return Promise.all(
        visible.map(async (row) => ({
          ...withoutStoredFacts(row),
          canContinue: await canContinueOnWeb(principalId, row, sharedAccess),
          ...ownRunState(running.get(row.threadRef)),
        })),
      );
    },

    async expandSideChat(principalId, sessionId) {
      const session = await sessionForViewer(sessionId, principalId);
      if (!session?.sideChat || !(await mayWriteSession(principalId, session))) return null;
      await deps.sessions.updateSideChat(sessionId, { expanded: true });
      const expanded = await sessionForViewer(sessionId, principalId);
      return expanded && withoutStoredFacts(expanded);
    },

    async sessionChildren(principalId, sessionId) {
      const root = await sessionForViewer(sessionId, principalId);
      if (!root) return null;
      const children = await deps.sessions.listDescendantsForParticipant(root.id, principalId, MAX_LISTED_CHILDREN);
      return decorateSessions(principalId, children);
    },

    async sessionRow(principalId, ref) {
      const id = ref.id ?? (ref.threadRef ? (await deps.sessions.getByThread(ref.threadRef))?.id : undefined);
      if (!id) return null;
      const session = await sessionForViewer(id, principalId);
      if (!session) return null;
      const row = withoutStoredFacts(session);
      const [decorated] = await decorateSessions(principalId, [row]);
      return decorated ?? null;
    },

    async searchSessions(
      viewer,
      query,
      { limit = SEARCH_HIT_LIMIT, titlesOnly = false, room, shared = false }: Parameters<App["searchSessions"]>[2] = {},
    ) {
      const principalId = viewer.actorId;
      const capped = Math.max(1, Math.min(Math.floor(limit), 100));
      if (titlesOnly) return titleSearchHits(principalId, query, capped, viewer.botActor, room, shared);
      const [hits, titleHits] = await Promise.all([
        deps.sessions.searchEntries(principalId, query, capped, viewer.botActor, room, shared),
        titleSearchHits(principalId, query, capped, viewer.botActor, room, shared),
      ]);
      const allowed = await managedGroupMemberships(
        hits.map((hit) => hit.scopeId),
        principalId,
      );
      const entryHits: SessionSearchHit[] = hits.flatMap((hit) => {
        if (allowed.get(hit.scopeId) === false) return [];
        return [
          {
            sessionId: hit.sessionId,
            title: hit.title ?? null,
            scopeId: hit.scopeId,
            ...(hit.channelName ? { channelName: hit.channelName } : {}),
            ...(hit.surface ? { surface: hit.surface } : {}),
            seq: hit.seq,
            entryType: hit.type,
            ...(hit.author ? { author: hit.author } : {}),
            snippet: searchSnippet(hit.text, searchTerms(query)),
            createdAt: hit.createdAt,
            ...(hit.archived ? { archived: true } : {}),
          },
        ];
      });
      const bySession = Map.groupBy(entryHits, (hit) => hit.sessionId);
      const ranked = titleHits.flatMap((hit) => bySession.get(hit.sessionId) ?? [hit]);
      const rest = entryHits.filter((hit) => !titleHits.some((t) => t.sessionId === hit.sessionId));
      return [...ranked, ...rest].slice(0, capped);
    },

    async sessionBackground(sessionId, viewer) {
      const session = await sessionForViewer(sessionId, viewer);
      if (!session) return null;
      const now = Date.now();
      const jobs = ((await deps.processes?.listLive(now)) ?? [])
        .filter((r) => r.kind === "background" && r.sessionRef === session.threadRef)
        .sort((a, b) => b.startedAt - a.startedAt)
        .map((r) => ({
          processId: r.processId,
          command: r.command,
          ...(r.purpose ? { purpose: r.purpose } : {}),
          startedAt: r.startedAt,
          expiresAt: r.expiresAt,
        }));
      const watches = ((await deps.monitors?.enabled()) ?? [])
        .filter((m) => m.threadRef === session.threadRef && m.expiresAt > now)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((m) => ({
          id: m.id,
          processId: m.processId,
          command: m.command,
          ...(m.pattern !== undefined ? { pattern: m.pattern } : {}),
          ...(m.instructions !== undefined ? { instructions: m.instructions } : {}),
          createdAt: m.createdAt,
          expiresAt: m.expiresAt,
          ...(m.lastFiredAt !== undefined ? { lastFiredAt: m.lastFiredAt } : {}),
        }));
      const crons = await Promise.all(
        (await deps.crons.list())
          .filter((c) => cronIsActive(c) && cronTiedTo(c, session.threadRef))
          .sort((a, b) => b.createdAt - a.createdAt)
          .map(async (c) => {
            const last = (await deps.crons.listFires(c.id, { limit: 1 })).runs[0];
            return {
              id: c.id,
              ...(c.title !== undefined ? { title: c.title } : {}),
              ...(c.nextFireAt !== undefined ? { nextFireAt: c.nextFireAt } : {}),
              ...(last ? { lastFire: { firedAt: last.firedAt, ...(last.status ? { status: last.status } : {}) } } : {}),
            };
          }),
      );
      return { jobs, watches, crons };
    },

    async readSessionBackgroundOutput(sessionId, processId, viewer, sinceCursor) {
      const session = await sessionForViewer(sessionId, viewer);
      if (!session || !deps.processes || !deps.sandbox || !supportsProcessSessions(deps.sandbox)) return null;
      const sandbox = deps.sandbox;
      const rec = await deps.processes.get(processId);
      if (!rec || rec.kind !== "background" || rec.sessionRef !== session.threadRef) return null;
      const handle = await sandbox.provision(rec.scopeId, rec.sandboxId ? { sandboxId: rec.sandboxId } : undefined);
      try {
        const read = await sandbox.readProcess(handle, processId, { sinceCursor, maxBytes: 65_536, waitMs: 0 });
        return {
          chunk: read.chunks,
          cursor: read.cursor,
          state: read.status.state,
          ...(read.status.state === "exited" ? { exitCode: read.status.code } : {}),
        };
      } catch (e) {
        if (e instanceof ProcessSessionGoneError) return { chunk: "", cursor: sinceCursor, state: "exited" };
        throw e;
      } finally {
        await sandbox
          .teardown(handle, { keepWarm: true })
          .catch(swallowAs("app sessions: release process sandbox", undefined));
      }
    },

    listContexts(principalId) {
      return contextsFor(principalId);
    },

    async listProjects(principalId) {
      return projectsForViewer(principalId);
    },

    async createProject(principalId, name) {
      const principal = deps.identity.classify(principalId);
      if (!deps.projects || !deps.identity.isInternal(principal) || !name.trim()) return null;
      const project = await deps.projects.create({ name, ownerId: principalId });
      h.recordAudit({
        at: Date.now(),
        principalId,
        action: "project.create",
        resource: project.id,
        scopeLabel: projectScopeId(project.id),
      });
      return projectView(project);
    },

    async addProjectMember(id, principalId, memberId) {
      if (!deps.projects) return { status: "not_found" };
      if (!deps.identity.isInternal(deps.identity.classify(principalId))) return { status: "forbidden" };
      const existing = await deps.projects.get(id);
      if (!existing || existing.orgId !== orgIdOf()) return { status: "not_found" };
      const directoryMember = await h.directoryMember(memberId);
      const principal = deps.identity.classify(memberId);
      if (!directoryMember || directoryMember.type !== "internal" || !deps.identity.isInternal(principal))
        return { status: "invalid_member" };
      const result = await deps.projects.addMember(id, principalId, memberId, async ({ project, changed }) => {
        if (changed)
          h.recordAudit({
            at: Date.now(),
            principalId,
            action: "project.member.add",
            resource: memberId,
            scopeLabel: projectScopeId(project.id),
          });
        const member = changed
          ? memberId
          : [project.ownerId, ...project.memberIds, ...(project.channelMemberIds ?? [])].find((m) =>
              samePerson(m, memberId),
            );
        if (member) await reconcileProjectMembers(project, { added: [member] });
      });
      if (result.status === "ok") {
        return { ...result, project: await projectView(result.project) };
      }
      return result;
    },

    async removeProjectMember(id, principalId, memberId) {
      if (!deps.projects) return { status: "not_found" };
      if (!deps.identity.isInternal(deps.identity.classify(principalId))) return { status: "forbidden" };
      const existing = await deps.projects.get(id);
      if (!existing || existing.orgId !== orgIdOf()) return { status: "not_found" };
      const result = await deps.projects.removeMember(id, principalId, memberId, async ({ project, changed }) => {
        if (changed)
          h.recordAudit({
            at: Date.now(),
            principalId,
            action: "project.member.remove",
            resource: memberId,
            scopeLabel: projectScopeId(project.id),
          });
        if (!project.channelMemberIds?.some((m) => samePerson(m, memberId)))
          await reconcileProjectMembers(project, { removed: [memberId] });
      });
      if (result.status === "ok") {
        return { ...result, project: await projectView(result.project) };
      }
      return result;
    },

    async setProjectSlackChannel(id, principalId, channel) {
      if (!deps.projects) return { status: "not_found" };
      if (!deps.identity.isInternal(deps.identity.classify(principalId))) return { status: "forbidden" };
      const existing = await deps.projects.get(id);
      if (!existing || existing.orgId !== orgIdOf()) return { status: "not_found" };
      let link: { channelId: string; channelName: string } | null = null;
      if (channel !== null) {
        const wanted = channel.trim().replace(/^#/, "");
        if (!wanted) return { status: "invalid_channel" };
        const findChannel = async () => {
          const reachable = await deps.directory.listChannelsFor(principalId).catch(() => []);
          return (
            reachable.find((c) => c.channelId === wanted) ??
            reachable.find((c) => c.name.toLowerCase() === wanted.toLowerCase())
          );
        };
        let match = await findChannel();
        if (!match) {
          await h.refreshSurfaceDirectory().catch(() => undefined);
          match = await findChannel();
        }
        if (!match) return { status: "invalid_channel" };
        const channelScope = scopeId("channel", match.channelId);
        if (await deps.sessions.scopeHasSessions(channelScope)) return { status: "channel_in_use" };
        link = { channelId: match.channelId, channelName: match.name };
      }
      const result = await deps.projects.setSlackChannel(
        id,
        principalId,
        link,
        async ({ project, changed }, previous) => {
          if (changed)
            h.recordAudit({
              at: Date.now(),
              principalId,
              action: link ? "project.slack_channel.link" : "project.slack_channel.unlink",
              resource: link?.channelId ?? previous?.slackChannel?.channelId ?? existing.slackChannel?.channelId ?? "",
              scopeLabel: projectScopeId(project.id),
            });
          const droppedChannel =
            !link || (previous?.slackChannel !== undefined && previous.slackChannel.channelId !== link.channelId);
          if (changed && droppedChannel) {
            const manualKeys = h.manualMemberKeys(project);
            const removed = (previous?.channelMemberIds ?? []).filter((m) => !manualKeys.has(personKey(m)));
            await reconcileProjectMembers(project, { removed }, principalId);
          }
        },
      );
      if (result.status !== "ok") return result;
      if (link) await syncProjectChannelRoster(result.project, principalId);
      const fresh = (await deps.projects.get(id)) ?? result.project;
      return { ...result, project: await projectView(fresh) };
    },

    async renameProject(id, principalId, name) {
      if (!deps.projects) return { status: "not_found" };
      if (!deps.identity.isInternal(deps.identity.classify(principalId))) return { status: "forbidden" };
      const existing = await deps.projects.get(id);
      if (!existing || existing.orgId !== orgIdOf()) return { status: "not_found" };
      const result = await deps.projects.rename(id, principalId, name, async ({ project, changed }) => {
        if (changed)
          h.recordAudit({
            at: Date.now(),
            principalId,
            action: "project.rename",
            resource: project.id,
            scopeLabel: projectScopeId(project.id),
          });
      });
      if (result.status === "ok") {
        return { ...result, project: await projectView(result.project) };
      }
      return result;
    },

    async setProjectIcon(id, principalId, icon) {
      if (!deps.projects) return { status: "not_found" };
      if (!deps.identity.isInternal(deps.identity.classify(principalId))) return { status: "forbidden" };
      const existing = await deps.projects.get(id);
      if (!existing || existing.orgId !== orgIdOf()) return { status: "not_found" };
      if (icon?.kind === "custom") {
        const catalog = await deps.config.getSlackEmojiCatalogDurable(scopeId("org", orgIdOf()));
        if (!catalog?.emoji[icon.name]) return { status: "invalid_icon" };
      }
      const result = await deps.projects.setIcon(id, principalId, icon, async ({ project, changed }) => {
        if (changed)
          h.recordAudit({
            at: Date.now(),
            principalId,
            action: "project.icon",
            resource: project.id,
            scopeLabel: projectScopeId(project.id),
          });
      });
      if (result.status === "ok") {
        return { ...result, project: await projectView(result.project) };
      }
      return result;
    },

    async listScopeResources(tenant, principalId, scope) {
      if (!(await principalCanAccessCurrentScope(principalId, scope))) return null;
      const [page, allCrons, allWebhooks, allApps, allSkills] = await Promise.all([
        filesForViewer(tenant, principalId, false, undefined, scope),
        deps.crons.list(),
        deps.webhooks.list(),
        deps.deploy.listApps(),
        deps.skills.list(),
      ]);
      const files = [...page.owned, ...page.shared];
      let cursor = page.nextCursor;
      while (cursor) {
        const next = await filesForViewer(tenant, principalId, false, { limit: 200, cursor }, scope);
        files.push(...next.owned, ...next.shared);
        cursor = next.nextCursor;
      }
      files.sort((a, b) => b.createdAt - a.createdAt);
      const inScope = allApps.filter((d) => d.createdInScope === scope || d.ownerScopeId === scope);
      const permissions = await appPermissions(tenant, inScope, principalId);
      const publishedApps = inScope.flatMap((d, i): ScopeApp[] => {
        const permission = permissions[i];
        return permission
          ? [
              {
                id: d.id,
                name: d.displayName ?? d.name ?? d.id,
                status: d.status,
                permission,
                currentVersion: d.currentVersion,
              },
            ]
          : [];
      });
      const skills = allSkills
        .filter((s) => s.scopeId === scope)
        .map((s) => ({ id: s.id, name: s.manifest.name, description: s.manifest.description, status: s.status }));
      return {
        files,
        webhooks: allWebhooks.filter((w) => w.ownerScopeId === scope),
        crons: allCrons.filter((c) => c.ownerScopeId === scope),
        apps: publishedApps,
        skills,
        manageable: await principalCanManageScope(principalId, scope),
      };
    },

    managesScope(principalId, scope) {
      return principalCanManageScope(principalId, scope);
    },

    currentScopeMembers: createCurrentScopeMembers(
      {
        managedGroups: deps.managedGroups,
        directory: deps.directory,
        identity: deps.identity,
      },
      true,
    ),
    isCurrentSharedScopeMember(principalId, scope) {
      const { kind } = parseScopeId(scope);
      return kind === "channel" || kind === "group"
        ? principalCanWriteScope(principalId, scope)
        : Promise.resolve(false);
    },

    isOpenScopeMember(principalId, scope) {
      return isOpenScopeMember({
        actorId: principalId,
        scope,
        config: deps.config,
        isCurrentSharedScopeMember: principalCanWriteScope,
      });
    },

    roomAudience,
    canReadRoomSession,
    membershipControlsScope(scope) {
      return membershipControlsScope(scope);
    },

    async authorizesCapabilityScope(claims) {
      return authorizesCapabilityScope(claims);
    },

    async authorizesAudienceScope(capability, roomScope) {
      return authorizesAudienceScope(capability, roomScope);
    },

    async updateSession(sessionId, viewer, patch) {
      const principalId = viewer.actorId;
      const audience = await sessionAudienceFor(viewer);
      if (!audience) return null;
      if (audience.onlySessionId && sessionId !== audience.onlySessionId) return null;
      const shared = !audience.inOwnPrivate;
      const session = await sessionForViewer(sessionId, principalId, shared);
      if (!session || !sessionVisibleTo(viewer, session) || isPrivateWebRoomSession(session, audience)) return null;
      if (shared && session.scopeId !== audience.roomScope) return null;
      if (!(await allowedInRoomAudience(session, audience))) return null;
      await deps.sessions.updateParticipantView(sessionId, principalId, patch);
      const updated = await sessionForViewer(sessionId, principalId, shared);
      return (
        updated && {
          ...withoutStoredFacts(updated),
          canContinue: await canContinueOnWeb(principalId, updated),
        }
      );
    },

    async listScopePins(tenant, rawScope, viewer): Promise<ScopePinsView | null> {
      const scope = validPinScope(rawScope);
      if (!scope || !(await canReadPinScope(tenant, viewer, scope))) return null;
      const audience = await sessionAudienceFor(viewer);
      if (!audience) return null;
      const [byScope, canPin] = await Promise.all([
        pinnedSessionsForViewer(tenant, [scope], viewer, audience),
        canWritePinScope(viewer, scope),
      ]);
      return { scopeId: scope, canPin, sessions: byScope.get(scope) ?? [] };
    },

    async listScopePinsBatch(tenant, rawScopes, viewer): Promise<Map<ScopeId, Session[]>> {
      const scopes = [...new Set(rawScopes.map(validPinScope).filter((s): s is ScopeId => s !== null))];
      if (!scopes.length) return new Map();
      const readable = await readablePinScopes(tenant, viewer, scopes);
      if (!readable.length) return new Map();
      const audience = await sessionAudienceFor(viewer);
      if (!audience) return new Map();
      return pinnedSessionsForViewer(tenant, readable, viewer, audience);
    },

    async pinScopeSession(tenant, rawScope, sessionId, viewer): Promise<ScopePinResult> {
      const scope = validPinScope(rawScope);
      if (!scope) return { status: "invalid", message: "invalid scopeId" };
      if (!(await canReadPinScope(tenant, viewer, scope))) return { status: "not_found" };
      if (!(await canWritePinScope(viewer, scope))) return { status: "forbidden" };
      const audience = await sessionAudienceFor(viewer);
      if (!audience) return { status: "forbidden" };
      if (audience.onlySessionId && sessionId !== audience.onlySessionId) return { status: "not_found" };
      const shared = !audience.inOwnPrivate;
      const session = await sessionForViewer(sessionId, viewer.actorId, shared);
      if (!session || !sessionVisibleTo(viewer, session) || isPrivateWebRoomSession(session, audience))
        return { status: "not_found" };
      if (shared && !(await allowedInRoomAudience(session, audience))) return { status: "not_found" };
      if (session.ephemeral || session.parentSessionId !== undefined || isSubagentThreadRef(session.threadRef))
        return { status: "invalid", message: "only top-level durable sessions can be pinned" };
      const pinned = await deps.sessions.pinSession(tenant, scope, session.id, viewer.actorId);
      if (!pinned) return { status: "invalid", message: "only top-level durable sessions can be pinned" };
      h.recordAudit({
        at: Date.now(),
        principalId: viewer.actorId,
        action: "scope-pin.add",
        resource: session.id,
        scopeLabel: scope,
      });
      return { status: "ok", scopeId: scope, sessionId: session.id, pinned: true };
    },

    async unpinScopeSession(tenant, rawScope, sessionId, viewer): Promise<ScopePinResult> {
      const scope = validPinScope(rawScope);
      if (!scope) return { status: "invalid", message: "invalid scopeId" };
      if (!(await canReadPinScope(tenant, viewer, scope))) return { status: "not_found" };
      if (!(await canWritePinScope(viewer, scope))) return { status: "forbidden" };
      const audience = await sessionAudienceFor(viewer);
      if (!audience) return { status: "forbidden" };
      if (audience.onlySessionId && sessionId !== audience.onlySessionId) return { status: "not_found" };
      const removed = await deps.sessions.unpinSession(tenant, scope, sessionId);
      if (removed)
        h.recordAudit({
          at: Date.now(),
          principalId: viewer.actorId,
          action: "scope-pin.remove",
          resource: sessionId,
          scopeLabel: scope,
        });
      return { status: "ok", scopeId: scope, sessionId, pinned: false };
    },

    async detachSession(sessionId, principalId) {
      const detach = async () => {
        const session = await sessionForViewer(sessionId, principalId);
        if (!session?.parentSessionId || !(await principalCanWriteScope(principalId, session.scopeId))) return null;
        await deps.sessions.setParentSession(sessionId, null);
        return { detached: true as const };
      };
      return deps.advisoryLock.withLock("session-tree-admission", detach);
    },

    async cancelSessionGoal(sessionId, principalId) {
      const session = await sessionForViewer(sessionId, principalId);
      if (!session || !(await mayWriteSession(principalId, session))) return null;
      const currentGoal = async () => openGoal((await deps.sessions.goals([session.id])).get(session.id));
      const before = await currentGoal();
      if (!before) return { cancelled: false as const, reason: "no_open_goal" as const };
      if (before.status === "active")
        for (const run of await deps.runs.inFlightForThread(session.threadRef))
          if (run.status === "running")
            await deps.signals?.send(run.id, { kind: "abort", reason: "because its goal was cancelled" });
      if (!(await waitForNoRunningRun(deps.runs, session.threadRef, GOAL_CANCEL_WAIT_MS)))
        return { cancelled: false as const, reason: "busy" as const };
      const goal = await currentGoal();
      if (!goal) return { cancelled: false as const, reason: "no_open_goal" as const };
      cancelGoal(goal, "Cancelled from the goal bar.");
      await deps.sessions.setGoal({ sessionId: session.id }, goal, [goalCancelledItem(goal, principalId)]);
      return { cancelled: true as const };
    },

    async resumeSessionGoal(sessionId, principalId) {
      const session = await sessionForViewer(sessionId, principalId);
      if (!session || !(await mayWriteSession(principalId, session))) return null;
      if (!(await waitForNoRunningRun(deps.runs, session.threadRef, 0)))
        return { resumed: false as const, reason: "busy" as const };
      const goal = openGoal((await deps.sessions.goals([session.id])).get(session.id));
      if (!goal) return { resumed: false as const, reason: "no_open_goal" as const };
      if (goal.status === "paused") {
        resumeGoal(goal);
        await deps.sessions.setGoal({ sessionId: session.id }, goal);
      }
      return { resumed: true as const, goal: goalView(goal) };
    },

    async regenerateTitle(sessionId, principalId) {
      const session = await sessionForViewer(sessionId, principalId);
      if (!session) return null;
      const parsed = parseScopeId(session.scopeId);
      return deps.orchestrator.regenerateTitle(
        sessionId,
        principalId,
        parsed.kind === "group" && projectIdFromGroupRef(parsed.ref) !== null,
      );
    },

    async suggestNextPrompt(tenant, sessionId, principalId) {
      if (!(await sessionForViewer(sessionId, principalId))) return null;
      return deps.orchestrator.suggestNextPrompt(tenant, sessionId, principalId);
    },

    async forkSession(sessionId, principalId, opts) {
      if (!(await sessionForViewer(sessionId, principalId))) return null;
      const source = await deps.sessions.get(sessionId);
      if (!source || source.ephemeral) return null;
      const parsed = parseScopeId(source.scopeId);
      const fork = async (projectMembers?: readonly string[]) => {
        const visible = (await transcripts.forViewer(sessionId, principalId)).items;
        const upToSeq = opts?.upToSeq;
        const copied = upToSeq === undefined ? visible : visible.filter((item) => placedSeq(item) <= upToSeq);
        if (
          opts?.sideChat &&
          (!isSideChatAnchor(opts.sideChat) || !copied.some((item) => item.seq === opts.sideChat!.entrySeq))
        )
          throw new SideChatAnchorError();
        const threadRef = `web:${principalId}:${randomUUID()}`;
        const own = isSharedChatScope(source.scopeId);
        const forked = await deps.sessions.getOrCreateByThread(
          threadRef,
          own ? "dm" : source.type,
          own ? scopeId("personal", principalId) : source.scopeId,
          source.channelName,
          "web",
        );
        const copiedItems = await deps.sessions.appendCopies({ sessionId: forked.id }, copied);
        const forkBoundarySeq = copiedItems.at(-1)?.seq ?? null;
        if (forkBoundarySeq !== null) {
          await deps.sessions.updateForkProvenance(forked.id, {
            forkedFrom: { sessionId, title: source.title ?? null },
            forkBoundarySeq,
            ...(opts?.sideChat ? { sideChat: { ...opts.sideChat, expanded: false } } : {}),
          });
        }
        await Promise.all(
          (projectMembers ?? [principalId]).map((memberId) => deps.sessions.addParticipant(forked.id, memberId)),
        );
        const sourceTitle = source.title?.trim();
        if (sourceTitle && projectMembers === undefined)
          await deps.sessions.updateTitle(forked.id, `${sourceTitle} (fork)`);
        h.recordAudit({
          at: Date.now(),
          principalId,
          action: "session.fork",
          resource: sessionId,
          scopeLabel: source.scopeId,
        });
        const stored = (await deps.sessions.get(forked.id)) ?? forked;
        const session = { ...stored, canContinue: await canContinueOnWeb(principalId, stored) };
        return { session, items: (await transcripts.forRender(forked.id)).items };
      };
      const projectId = parsed.kind === "group" ? projectIdFromGroupRef(parsed.ref) : null;
      if (!projectId) return fork();
      const projects = deps.projects;
      if (!projects) return null;
      return projects.withRosterLock(projectId, async (project) => {
        if (project.orgId !== orgIdOf()) return null;
        const members = await projects.members(parsed.ref);
        if (!members?.some((id) => samePerson(id, principalId))) return null;
        return fork(members);
      });
    },

    async spawnSession(principalId, opts) {
      const scope = isSharedChatScope(opts.scopeId) ? scopeId("personal", principalId) : opts.scopeId;
      const parsed = parseScopeId(scope);
      const create = async (projectMembers?: readonly string[], channelName?: string) => {
        const threadRef = opts.threadRef ?? `web:${principalId}:${randomUUID()}`;
        let kind: "group" | "channel" | "dm" = "dm";
        if (parsed.kind === "group") kind = "group";
        else if (parsed.kind === "channel") kind = "channel";
        const session = await deps.sessions.getOrCreateByThread(threadRef, kind, scope, channelName, "web");
        await Promise.all(
          (projectMembers ?? [principalId]).map((memberId) => deps.sessions.addParticipant(session.id, memberId)),
        );
        if (opts.title?.trim()) await deps.sessions.updateTitle(session.id, opts.title.trim());
        h.recordAudit({
          at: Date.now(),
          principalId,
          action: "session.spawn",
          resource: session.id,
          scopeLabel: scope,
        });
        const stored = (await deps.sessions.get(session.id)) ?? session;
        return { session: { ...stored, canContinue: await canContinueOnWeb(principalId, stored) } };
      };
      if (parsed.kind === "personal") {
        return samePerson(parsed.ref, principalId) ? create() : null;
      }
      const projectId = parsed.kind === "group" ? projectIdFromGroupRef(parsed.ref) : null;
      if (projectId) {
        const projects = deps.projects;
        if (!projects) return null;
        return projects.withRosterLock(projectId, async (project) => {
          if (project.orgId !== orgIdOf()) return null;
          const members = await projects.members(parsed.ref);
          if (!members?.some((id) => samePerson(id, principalId))) return null;
          return create(members, project.name);
        });
      }
      if (!(await principalCanAccessCurrentScope(principalId, scope))) return null;
      return create();
    },

    async deleteEphemeralSession(tenant, threadRef, principalId) {
      const session = await deps.sessions.getByThread(threadRef);
      if (!session?.ephemeral) return { deleted: false, reason: "not_found" };
      const visible = await sessionForViewer(session.id, principalId);
      if (!visible) return { deleted: false, reason: "not_found" };
      await deps.sessions.markEphemeralExpired(tenant, session.id);
      const active = await deps.runs.inFlightForThread(threadRef);
      for (const run of active) {
        if (run.status === "pending") await deps.runs.withdraw(run.id);
        else if (deps.signals) await deps.signals.send(run.id, { kind: "abort" });
      }
      if (active.some((r) => r.status === "running")) {
        await waitForNoRunningRun(deps.runs, threadRef, 5_000).catch((err: unknown) =>
          reportFailure("ephemeral.delete.wait", err),
        );
      }
      if ((await deps.runs.inFlightForThread(threadRef)).length) return { deleted: false, reason: "in_flight" };
      await purgeSession(tenant, session.id, threadRef);
      return { deleted: true };
    },

    async purgeExpiredEphemeralSessions(cutoffMs, opts) {
      const deadline = opts?.deadline ?? Infinity;
      const batchSize = 100;
      let afterId = "";
      let purged = 0;
      while (Date.now() < deadline && !opts?.stop?.()) {
        let count = 0;
        let lastId = afterId;
        await claimThenBind(
          async () => {
            const batch = await deps.sessions.claimExpiredEphemeral(cutoffMs, batchSize, afterId);
            count = batch.length;
            if (batch.length) lastId = batch[batch.length - 1]!.id;
            return batch;
          },
          async (id: string, tenant: Tenant) => {
            const session = await deps.sessions.get(id);
            if (!session?.ephemeral) return;
            if ((await deps.runs.inFlightForThread(session.threadRef)).length) return;
            await purgeSession(tenant, session.id, session.threadRef);
            purged++;
          },
        );
        if (count < batchSize || lastId === afterId) break;
        afterId = lastId;
      }
      return purged;
    },

    async deleteSession(tenant, sessionId, principalId, signOff) {
      const session = await sessionForViewer(sessionId, principalId);
      if (!session || parseScopeId(session.scopeId).kind !== "personal") return "not_found";
      if (!(await mayWriteSession(principalId, session))) return "not_found";
      const dependents = await deps.sessions.dependentsOf(tenant, sessionId);
      const tree = [...dependents, session];
      if ((await deps.runs.activeForThreads(tree.map((s) => s.threadRef))).size) return "in_flight";
      if (!(await signOff(`Delete conversation ${JSON.stringify(session.title ?? sessionId)} for good`))) return "held";
      for (const s of tree) await purgeSession(tenant, s.id, s.threadRef);
      h.recordAudit({
        at: Date.now(),
        principalId,
        action: "session.delete",
        resource: sessionId,
        scopeLabel: session.scopeId,
        detail: `dependents=${dependents.length}`,
      });
      return "deleted";
    },

    async discardSession(sessionId, principalId) {
      const session = await sessionForViewer(sessionId, principalId);
      if (!session) return false;
      if ((await deps.runs.inFlightForThread(session.threadRef)).length) return false;
      if (!(await deps.sessions.deleteSessionIfEmpty(sessionId))) return false;
      h.recordAudit({
        at: Date.now(),
        principalId,
        action: "session.discard",
        resource: sessionId,
        scopeLabel: session.scopeId,
      });
      return true;
    },

    async grant(tenant, g, opts) {
      const ref = parseRef(g.ref);
      const publishedApp = ref.kind === "deploy" ? await deps.deploy.getApp(ref.id) : null;
      if (ref.kind === "deploy") {
        if (!publishedApp) throw new DeployAccessError("not_found", `no such app: ${ref.id}`);
        g = {
          ...g,
          granteeScopeId: await appShareScope(
            g.granteeScopeId,
            g.permission,
            async (email) =>
              deps.identity.isInternal(deps.identity.classify(email)) &&
              (await h.directoryMember(email))?.type === "internal",
          ),
        };
        await deps.deploy.assertShareAllowed(publishedApp, g.granteeScopeId, g.permission, g.grantedBy);
      }
      await deps.acl.grant(tenant, g, await artifactAuthor(g.ownerScopeId, g.ref));
      deps.auditLog.record(tenant, {
        at: Date.now(),
        principalId: g.grantedBy,
        action: "grant",
        resource: g.ref,
        scopeLabel: g.granteeScopeId,
      });
      if (publishedApp && opts?.notify !== false)
        await notifyAppShared(deps, publishedApp, g.granteeScopeId, g.permission, g.grantedBy);
    },
    async grantees(tenant, ownerScopeId, ref) {
      return (await deps.acl.grantsFor(tenant, ownerScopeId, ref)).map((g) => ({
        scope: g.granteeScopeId,
        permission: g.permission,
      }));
    },
    async revokeGrant(tenant, ownerScopeId, ref, granteeScopeId, revokedBy) {
      await deps.acl.revoke(
        tenant,
        ownerScopeId,
        ref,
        granteeScopeId,
        revokedBy,
        await artifactAuthor(ownerScopeId, ref),
      );
      deps.auditLog.record(tenant, {
        at: Date.now(),
        principalId: revokedBy,
        action: "revoke",
        resource: ref,
        scopeLabel: granteeScopeId,
      });
    },
    async promoteSkill(id, targetScopeId, actorId, personAuthority) {
      if (parseScopeId(targetScopeId).kind !== "org")
        throw new Error("promote targets the org scope — use share or move for anything narrower");
      if (personAuthority !== true)
        throw new AdminError(403, "promoting a skill org-wide takes a person's own authority");
      if (!deps.admin) throw new Error("org promotion requires an admin service");
      const status = await deps.admin.adminStatusOf(ambientTenant(), { id: actorId, type: "internal" });
      if (!status.isAdmin) throw new AdminError(403, "only an org admin can promote a skill org-wide");
      const promoted = await deps.skills.promote(id, targetScopeId);
      h.recordAudit({
        at: Date.now(),
        principalId: actorId,
        action: "skill_promote",
        resource: id,
        scopeLabel: targetScopeId,
      });
      return promoted;
    },

    belongsToScope(principalId, scope) {
      return principalCanAccessCurrentScope(principalId, scope);
    },

    belongsToScopes(tenant, principalId, scopes) {
      return belongsToScopes(tenant, principalId, scopes);
    },

    async isOrgAdmin(principalId) {
      return (await deps.isOrgAdmin?.(principalId)) === true;
    },

    canManageArtifactHome(homeScopeId, createdBy, principalId) {
      return principalManagesArtifactHome(homeScopeId, createdBy, principalId);
    },

    artifactGrantPermission(ownerScopeId, ref, principalId) {
      return h.artifactGrantPermission(ownerScopeId, ref, principalId);
    },

    async getArtifactHome(type, idOrName): Promise<ArtifactHome | null> {
      if (type === "skill") {
        const s = await deps.skills.get(idOrName);
        return s
          ? {
              id: s.id,
              ownerScopeId: s.scopeId,
              createdBy: s.createdBy,
              grantRef: encodeRef(skillRef(s.id)),
              name: s.manifest.name,
            }
          : null;
      }
      if (type === "cron") {
        const c = await deps.crons.get(idOrName);
        return c
          ? {
              id: c.id,
              ownerScopeId: c.ownerScopeId,
              createdBy: c.createdBy,
              grantRef: encodeRef(cronRef(c.id)),
              ...(c.title ? { name: c.title } : {}),
            }
          : null;
      }
      if (type === "file") {
        const f = await deps.files.get(idOrName);
        return f
          ? {
              id: f.id,
              ownerScopeId: f.ownerScopeId,
              createdBy: f.createdBy,
              grantRef: encodeRef(fileRef(f.id)),
              name: f.name,
            }
          : null;
      }
      const d = await deps.deploy.getApp(idOrName);
      return d
        ? {
            id: d.id,
            ownerScopeId: d.ownerScopeId,
            createdBy: d.createdBy,
            grantRef: encodeRef(deployRef(d.id)),
            ...((d.name ?? d.displayName) ? { name: d.name ?? d.displayName } : {}),
          }
        : null;
    },

    async moveArtifactHome(tenant, type, id, toScope, movedBy) {
      if (type === "deploy") {
        await deps.deploy.transferAppOwner(id, toScope, { callerId: movedBy });
        return;
      }
      if (type === "cron") throw new Error("moving a cron's home isn't supported — share it instead (add a grant)");
      if (type === "file" && parseScopeId(toScope).kind !== "persona")
        throw new Error("a file's home can only move into a persona — share it instead (add a grant)");
      if (type === "skill") await deps.skills.move(id, toScope);
      else {
        const file = await deps.files.get(id);
        if (!file) throw new Error(`no Files record "${id}"`);
        await deps.acl.rehome(tenant, id, file.ownerScopeId, toScope);
        await deps.files.setOwnerScope(tenant, id, toScope);
      }
      h.recordAudit({
        at: Date.now(),
        principalId: movedBy,
        action: `${type}_move`,
        resource: id,
        scopeLabel: toScope,
      });
    },

    getSoul(scopeIdValue, reader) {
      const orgScopeId = scopeId("org", orgIdOf());
      const orgSoul = deps.config.getSoul(orgScopeId);
      const readable = loadsScopeContext(reader.actorId, scopeIdValue, reader.ownScopeBotWork);
      const soul = readable ? deps.config.getSoul(scopeIdValue) : null;
      return {
        scopeId: scopeIdValue,
        soul,
        soulVersion: readable ? deps.config.soulVersion(scopeIdValue) : 0,
        orgScopeId,
        orgSoul,
        orgSoulVersion: deps.config.soulVersion(orgScopeId),
        effectiveSoul: composeSoul(orgSoul, scopeIdValue === orgScopeId ? null : soul),
      };
    },

    async updateSoul(scopeIdValue, content, actorId, opts) {
      const { kind, ref } = parseScopeId(scopeIdValue);
      const allowedPersonal =
        kind === "personal" &&
        samePerson(ref, actorId) &&
        loadsScopeContext(actorId, scopeIdValue, opts?.botActor === true);
      const allowedShared = opts?.allowSharedScope && (kind === "channel" || kind === "group");
      if (!allowedPersonal && !allowedShared) {
        throw new SoulUpdateDeniedError();
      }
      const write = async (): Promise<number> => {
        let snapshot: Awaited<ReturnType<typeof deps.config.captureSoulSnapshot>> | undefined;
        try {
          await deps.config.refreshScope(scopeIdValue);
          snapshot = await deps.config.captureSoulSnapshot(scopeIdValue);
          const version =
            opts?.expectedVersion === undefined
              ? await deps.config.setSoul(scopeIdValue, content, actorId, opts?.sessionId)
              : await deps.config.setSoulIfVersion(
                  scopeIdValue,
                  opts.expectedVersion,
                  content,
                  actorId,
                  opts.sessionId,
                );
          if (version === null) throw new SoulVersionConflictError();
          h.recordAudit({
            at: Date.now(),
            principalId: actorId,
            action: "soul_update",
            resource: scopeIdValue,
            scopeLabel: scopeIdValue,
          });
          return version;
        } catch (error) {
          if (snapshot !== undefined) deps.config.restoreSoulCacheSnapshot(scopeIdValue, snapshot);
          if (opts?.expectedVersion !== undefined) await deps.config.refreshScope(scopeIdValue);
          throw error;
        }
      };
      return deps.advisoryLock.withLock(`admin-governance:${scopeIdValue}`, write);
    },
  };
}

function withoutStoredFacts<T extends Pick<Session, "spawnMeta" | "botWork" | "surfaceBinding">>(
  session: T,
): Omit<T, "spawnMeta" | "botWork" | "surfaceBinding"> {
  const { spawnMeta: _spawnMeta, botWork: _botWork, surfaceBinding: _surfaceBinding, ...shown } = session;
  return shown;
}
