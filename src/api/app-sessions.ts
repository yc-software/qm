import { isSideChatAnchor } from "../sessions/side-chat.ts";
import { composeSoul } from "../resolution/resolution-service.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import { selfReadAudience } from "../auth/self-read-audience.ts";
import { isOwnScopeBotWork, loadsScopeContext } from "../resolution/context-filter.ts";
import { createCurrentScopeMembers } from "../resolution/scope-membership.ts";
import { notifyAppShared } from "../deploy/share-notice.ts";
import { appShareScope } from "../deploy/email-access.ts";
import { DeployAccessError } from "../deploy/deploy-service.ts";
import { isSubagentThreadRef, LAST_SAID_SCAN, workingSessionThreadRefs } from "../sessions/session-syscalls.ts";
import { MAIN_CHAT_CLEARED, ownsMainChat, sinceCleared } from "../sessions/main-chat.ts";
import { latestShownReply } from "../sessions/message-revisions.ts";
import { isSharedChatScope } from "../sessions/shared-chat.ts";
import { sessionVisibleTo } from "../sessions/session-rows.ts";
import type { ParticipantPageQuery, SessionSearchRoom, ToolStep } from "../sessions/session-store.ts";
import type { Grant, ScopeId, Session } from "../types.ts";
import type { ByteRange } from "../files/durable-byte-store.ts";
import { isUserItem, type Item, messageTs, placedSeq, proseText } from "../sessions/items.ts";
import { orgId as orgIdOf } from "../config.ts";
import { actsAsScope, canonicalScopeId, isSystemActor, parseScopeId, personalScope, scopeId } from "../types.ts";
import { accountOf } from "../surfaces/contract.ts";
import type { Tenant } from "../tenants/context.ts";
import { isUuid } from "../../plugins/chassis/src/uuid.ts";
import { claimThenBind } from "../tenants/claim.ts";
import { reportFailure } from "../util/errors.ts";
import { snippet } from "../../plugins/chassis/src/text.ts";
import {
  fileArtifactId,
  artifactPath,
  fileEtag,
  matchesEditPrecondition,
  openAuthorizedArtifact,
  parseIfMatch,
  type FileArtifact,
} from "../files/file-artifact-store.ts";
import { windowedTranscript, type SessionOrigin } from "../sessions/session-store.ts";
import { createTranscriptSource, type TranscriptRead } from "../sessions/transcript-source.ts";
import { cancelGoal, goalCancelledItem, openGoal, resumeGoal } from "../agent/goal.ts";
import { goalView } from "../runs/turn-stream.ts";
import { SEARCH_HIT_LIMIT, searchSnippet, searchTerms } from "../sessions/entry-search.ts";
import { supportsProcessSessions } from "../sandbox/sandbox.ts";
import { ProcessSessionGoneError } from "../sandbox/exec-process-session.ts";
import { cronIsActive, cronTiedTo } from "../cron/cron-store.ts";
import { cronRef, deployRef, encodeRef, fileRef, parseRef, skillRef } from "../acl/resource-ref.ts";
import { meetingResource } from "./meeting-header.ts";
import { samePerson } from "../directory/person.ts";
import { AdminError } from "../admin/admin-service.ts";
import { swallowAs } from "../util/errors.ts";
import {
  STOP_RUN_WAIT_MS,
  stopThreadsRuns,
  waitForNoRunningRun,
  waitForNoRunningRuns,
  type Run,
} from "../runs/run-store.ts";
import { carriesPersonAuthority, type ArtifactHome } from "./artifact-share.ts";
import { randomUUID } from "node:crypto";
import { isOpenScopeMember } from "../resolution/sharing-access.ts";
import { isVisionAttachment, MAX_ATTACHMENT_BYTES, mimeFromName, safeAttachmentName } from "../core/attachments.ts";

import type { App, AppDeps } from "./app-types.ts";
import {
  SideChatAnchorError,
  SoulUpdateDeniedError,
  SoulVersionConflictError,
  toFileItem,
  type ScopeApp,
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

async function readTailWindow(
  read: (opts: { limit?: number; beforeSeq?: number; sinceSeq?: number }) => Promise<TranscriptRead>,
  window?: TranscriptWindow,
): Promise<TranscriptRead> {
  let limit = tailWindowLimit(window);
  let current = await read({ limit, beforeSeq: window?.beforeSeq, sinceSeq: window?.sinceSeq });
  while (
    limit !== undefined &&
    current.earlier > 0 &&
    current.items.length >= limit &&
    current.items.filter(isUserItem).length < window!.tailTurns!
  ) {
    limit *= 2;
    current = await read({ limit, beforeSeq: window?.beforeSeq });
  }
  return current;
}

const GOAL_CANCEL_WAIT_MS = 30_000;

const holdsItsFiles = (scope: ScopeId): boolean => parseScopeId(scope).kind === "persona";

interface ViewerCache {
  roomAuthorized?: () => Promise<boolean>;
  roomAudience?: () => Promise<{ internalRoom: boolean; audienceSets: Set<ScopeId>[] }>;
  myScopes?: () => Promise<ScopeId[]>;
  grants?: (resource: { ownerScopeId: ScopeId; ref: string }) => Promise<Grant[]>;
  canReadScope?: (principalId: string, scope: ScopeId) => Promise<boolean>;
}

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
  | "editFileForViewer"
  | "fileForViewer"
  | "sharedResourceForViewer"
  | "sharedRefsForViewer"
  | "openFileForViewer"
  | "fileOpenerForViewer"
  | "listSessions"
  | "listSessionPage"
  | "sessionTails"
  | "botOverview"
  | "sessionChildren"
  | "sideChats"
  | "expandSideChat"
  | "sessionRow"
  | "sessionRows"
  | "searchSessions"
  | "sessionBackground"
  | "readSessionBackgroundOutput"
  | "listContexts"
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
  | "clearMainChat"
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
  | "administersScope"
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
    sharedRefsForViewer,
    currentResourceScopesForViewer,
    contextsFor,
    currentApprovals,
    approvalsRaisedUnder,
    principalCanAccessCurrentScope,
    principalCanWriteScope,
    canContinueOnWeb,
    belongsToScopes,
    canReadScopes,
    appPermissions,
    principalCanManageScope,
    membershipControlsScope,
    authorizesCapabilityScope,
    principalManagesArtifactHome,
    rulesForRequest,
  } = h;
  const transcripts = createTranscriptSource(deps.sessions);
  const fireOrigins: ReadonlySet<SessionOrigin> = new Set(["cron", "webhook", "monitor", "loop"]);
  const validPinScope = (raw: string): ScopeId | null => {
    const trimmed = raw.trim() as ScopeId;
    const { kind, ref } = parseScopeId(trimmed);
    if (!kind || !ref) return null;
    const canonical = canonicalScopeId(trimmed);
    return kind === "org" && canonical !== scopeId("org", orgIdOf()) ? null : canonical;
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
    const allowed = new Set<ScopeId>();
    const check: ScopeId[] = [];
    for (const scope of scopes) {
      if (parseScopeId(scope).kind === "personal" && !ownPrivate) continue;
      if (actsAsScope(actorId, scope)) allowed.add(scope);
      else if (!systemActor) check.push(scope);
    }
    if (check.length) {
      const access = await canReadScopes(tenant, actorId, check);
      for (const scope of check) if (access.get(scope) === true) allowed.add(scope);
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
    return principalCanWriteScope(actorId, scope);
  };
  const pinnedSessionsForViewer = async (
    tenant: Tenant,
    scopes: readonly ScopeId[],
    viewer: Pick<CapabilityClaims, "actorId" | "botActor"> | CapabilityClaims,
    audience: NonNullable<Awaited<ReturnType<typeof sessionAudienceFor>>>,
    limit?: number,
  ): Promise<Map<ScopeId, Session[]>> => {
    const raw = await deps.sessions.listPinnedSessions(tenant, scopes, viewer.actorId, {
      shared: !audience.inOwnPrivate,
      botActor: viewer.botActor,
      ...(limit !== undefined ? { limit } : {}),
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
  const pinScopeSession: App["pinScopeSession"] = async (tenant, rawScope, sessionId, viewer) => {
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
  };
  const unpinScopeSession: App["unpinScopeSession"] = async (tenant, rawScope, sessionId, viewer) => {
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
  };
  const sharedResourceReadable = async (
    tenant: Tenant,
    resource: { ownerScopeId: ScopeId; ref: string },
    principalId: string,
    ownScopeBotWork: boolean,
    capability?: CapabilityClaims | null,
    cached?: ViewerCache,
  ): Promise<boolean> => {
    const { inOwnPrivate, roomScope } = selfReadAudience(capability, principalId);
    if (!inOwnPrivate) {
      if (!roomScope) return false;
      const ok = await (cached?.roomAuthorized
        ? cached.roomAuthorized()
        : authorizesAudienceScope(capability!, roomScope));
      if (!ok) return false;
    }
    if (!loadsScopeContext(principalId, resource.ownerScopeId, ownScopeBotWork)) return false;
    let grants: Grant[] | undefined;
    const loadGrants = async () =>
      (grants ??= cached?.grants
        ? await cached.grants(resource)
        : await deps.acl.grantsFor(tenant, resource.ownerScopeId, resource.ref));
    if (!inOwnPrivate) {
      if (resource.ownerScopeId === roomScope) return true;
      const resolved = await (cached?.roomAudience ? cached.roomAudience() : roomAudienceSets(capability!));
      if (resolved.internalRoom && resource.ownerScopeId === scopeId("org", orgIdOf())) return true;
      return grantsReachRoom(
        resource.ownerScopeId,
        await loadGrants(),
        roomScope!,
        resolved.internalRoom,
        resolved.audienceSets,
      );
    }
    const myScopes = await (cached?.myScopes
      ? cached.myScopes()
      : currentResourceScopesForViewer(principalId, ownScopeBotWork, resource.ownerScopeId, cached?.canReadScope));
    if (myScopes.includes(resource.ownerScopeId)) return true;
    return (await loadGrants()).some((g) => myScopes.includes(g.granteeScopeId));
  };
  const fileArtifactForViewer = async (
    tenant: Tenant,
    id: string,
    principalId: string,
    ownScopeBotWork: boolean,
    capability?: CapabilityClaims | null,
    cached?: ViewerCache & { artifact?: (fileId: string) => Promise<FileArtifact | null> },
  ) => {
    const art = await (cached?.artifact ? cached.artifact(id) : deps.files.get(id));
    if (!art) return null;
    const resource = { ownerScopeId: art.ownerScopeId, ref: art.id };
    return (await sharedResourceReadable(tenant, resource, principalId, ownScopeBotWork, capability, cached))
      ? art
      : null;
  };
  const artifactForEditor = async (
    tenant: Tenant,
    id: string,
    principalId: string,
    ownScopeBotWork = false,
    capability?: CapabilityClaims | null,
  ) => {
    const rules = rulesForRequest();
    const art = await fileArtifactForViewer(tenant, id, principalId, ownScopeBotWork, capability, {
      canReadScope: rules.canReadScope,
    });
    if (!art) return null;
    const manages = await rules.managesArtifactHome(art.ownerScopeId, art.createdBy, principalId);
    return { art, manages, editable: manages && !isVisionAttachment(art) };
  };
  const openArtifact = async (
    art: NonNullable<Awaited<ReturnType<typeof fileArtifactForViewer>>>,
    pickRange?: (sizeBytes: number, etag: string) => ByteRange | undefined,
  ) => {
    const range = pickRange?.(art.sizeBytes, fileEtag(art));
    const opened = await openAuthorizedArtifact(deps.files, art, range);
    if (!opened) return null;
    if (range !== undefined && range.end >= opened.sizeBytes) {
      opened.stream.destroy();
      return null;
    }
    return {
      name: opened.artifact.name,
      mimetype: opened.artifact.mimetype,
      etag: fileEtag(opened.artifact),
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
    return (await principalCanAccessCurrentScope(principalId, session.scopeId)) ? session : null;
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
    signal?: AbortSignal,
  ): Promise<SessionSearchHit[]> => {
    const matches = await deps.sessions.searchSessionTitles(principalId, query, capped, botActor, room, shared, signal);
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

  async function viewable(principalId: string, rows: Session[]): Promise<Session[]> {
    const allowed = await managedGroupMemberships(
      rows.map((row) => row.scopeId),
      principalId,
    );
    return rows.filter((row) => allowed.get(row.scopeId) !== false);
  }

  async function decorateSessions(principalId: string, rows: Session[]): Promise<Session[]> {
    const all = rows.map(withoutStoredFacts);
    const { descendants, raised } = await approvalsRaisedUnder(all, (ids) =>
      deps.sessions.getMany({ ids, threadRefs: [] }),
    );
    const approvalRows = (await currentApprovals(raised)).map(({ record }) => record);
    const waiting = new Set(approvalRows.filter((r) => r.blocksInput !== false).map((r) => r.sessionId));
    const asked = new Map<string, { pending: number; latestAt: number }>();
    for (const { sessionId, createdAt = 0, request } of approvalRows) {
      if (!samePerson(request?.actor.externalId, principalId)) continue;
      const { pending, latestAt } = asked.get(sessionId) ?? { pending: 0, latestAt: 0 };
      asked.set(sessionId, { pending: pending + 1, latestAt: Math.max(latestAt, createdAt) });
    }
    const workingThreadRefs = await workingSessionThreadRefs(deps.sessions, deps.runs, waiting);
    const sharedAccess = new Map<string, Promise<boolean>>(
      all
        .flatMap((s) =>
          isSharedChatScope(s.scopeId) ? [isSubagentThreadRef(s.threadRef) ? `subagent ${s.scopeId}` : s.scopeId] : [],
        )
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
      asked.size === 0 &&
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
      ...(asked.has(s.id) ? { approvals: asked.get(s.id)! } : {}),
      ...(failedChildren.has(s.id) ? { lastTurnFailed: true } : {}),
      ...(jobCounts.has(s.threadRef) ? { backgroundJobs: jobCounts.get(s.threadRef)! } : {}),
      ...(watchCounts.has(s.threadRef) ? { watches: watchCounts.get(s.threadRef)! } : {}),
      ...(cronCounts.has(s.threadRef) ? { crons: cronCounts.get(s.threadRef)! } : {}),
      ...(goals.has(s.id) ? { goal: goals.get(s.id)! } : {}),
      ...workingChildren.get(s.id),
      ...(subagents.has(s.id) ? { subagents: subagents.get(s.id)! } : {}),
    }));
  }

  return {
    async getSession(sessionId, window) {
      const session = await deps.sessions.get(sessionId);
      if (!session) return null;
      const [read, pinRecords] = await Promise.all([
        readTailWindow((opts) => transcripts.forRender(sessionId, opts), window),
        deps.sessions.listPins(sessionId),
      ]);
      const all = read.items;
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
      const sinceClear = window?.beforeSeq === undefined && ownsMainChat(principalId, found, found.personaId);
      const readTranscript = (given: { limit?: number; beforeSeq?: number; sinceSeq?: number }) => {
        const opts = { ...given, sinceClear };
        return participantSession
          ? transcripts.forViewer(sessionId, principalId, opts)
          : transcripts.forRender(sessionId, opts);
      };
      const [read, pinRecords, goals, latestPromptAt, run] = await Promise.all([
        readTailWindow(readTranscript, window),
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
      const visible = read.items;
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

    listFilesForViewer(tenant, principalId, opts, inScope, ownScopeBotWork, capability, withEtag) {
      return filesForViewer(tenant, principalId, ownScopeBotWork === true, opts, inScope, capability, withEtag);
    },

    async uploadFileForViewer(tenant, principalId, input) {
      const personal = scopeId("personal", principalId);
      const createdInScope = input.scopeId ?? personal;
      if (!(await principalCanAccessCurrentScope(principalId, createdInScope))) return null;
      const ownerScopeId = holdsItsFiles(createdInScope) ? createdInScope : personal;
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

    async editFileForViewer(tenant, id, principalId, ifMatch, impersonatedBy, verifySession) {
      const parsed = parseIfMatch(ifMatch);
      const admit = async (recheckIdentity = false) => {
        if (recheckIdentity) {
          if (verifySession) {
            if (!(await verifySession())) return "unauthorized";
          } else if (deps.identity) {
            await deps.identity.refresh?.(true);
            if (!deps.identity.isInternal(deps.identity.classify(principalId))) return "unauthorized";
          }
        }
        const held = await artifactForEditor(tenant, id, principalId);
        if (!held?.art.blobKey) return "not_found";
        if (!held.manages) return "forbidden";
        if (!held.editable) return "unsupported_media_type";
        if (parsed.kind === "missing") return "precondition_required";
        if (parsed.kind === "invalid") return "invalid_if_match";
        if (parsed.kind === "weak_only") return "weak_validator";
        if (parsed.kind === "empty") return "precondition_failed";
        return matchesEditPrecondition(held.art.blobKey, parsed) ? held.art : "stale";
      };
      const admitted = await admit();
      if (typeof admitted === "string") return admitted;
      if (parsed.kind !== "any" && parsed.kind !== "tags") return "invalid_if_match";
      return async (data) => {
        const art = await admit(true);
        if (typeof art === "string") return art;
        if (art.ownerScopeId !== admitted.ownerScopeId) return "stale";
        const edited = await deps.files.replaceContent(
          tenant,
          art,
          parsed,
          data,
          MAX_ATTACHMENT_BYTES,
          principalId,
          impersonatedBy,
          async () => {
            const rechecked = await admit(true);
            if (typeof rechecked === "string") return rechecked;
            return rechecked.ownerScopeId !== admitted.ownerScopeId ? "stale" : null;
          },
        );
        if (edited.status === "aborted") return edited.reason;
        if (edited.status === "stale") return "stale";
        if (edited.status === "expired") return "edit_expired";
        return { file: toFileItem(edited.artifact, { withEtag: true }), etag: fileEtag(edited.artifact) };
      };
    },

    sharedResourceForViewer(tenant, resource, principalId, capability) {
      const ownScopeBotWork = capability ? isOwnScopeBotWork(capability) : false;
      return sharedResourceReadable(tenant, resource, principalId, ownScopeBotWork, capability);
    },

    sharedRefsForViewer,

    async fileForViewer(tenant, id, principalId, ownScopeBotWork, capability, withEtag) {
      const art = await fileArtifactForViewer(tenant, id, principalId, ownScopeBotWork, capability);
      return art ? toFileItem(art, { withEtag }) : null;
    },

    async openFileForViewer(tenant, id, principalId, ownScopeBotWork, pickRange, capability, withEditing) {
      if (!withEditing)
        return this.fileOpenerForViewer(tenant, principalId, ownScopeBotWork, capability)(id, pickRange);
      const held = await artifactForEditor(tenant, id, principalId, ownScopeBotWork, capability);
      const opened = held && (await openArtifact(held.art, pickRange));
      return opened && { ...opened, editable: held.editable };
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
          ...(batch
            ? {
                myScopes: () => (myScopes ??= currentResourceScopesForViewer(principalId, ownScopeBotWork)),
                artifact: async (fileId) => (await loadBatch()).artifacts.get(fileId) ?? null,
                grants: async (file) => (await loadBatch()).grants.get(grantKey(file.ownerScopeId, file.ref)) ?? [],
              }
            : {}),
        });
      };
      const open = async (id: string, pickRange?: (sizeBytes: number, etag: string) => ByteRange | undefined) => {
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
        ...(query.meeting === true ? { meeting: true } : {}),
        ...(query.surface ? { surface: query.surface } : {}),
        ...(query.scopeId ? { scopeId: query.scopeId } : {}),
        ...(query.titleQuery ? { titleQuery: query.titleQuery } : {}),
        ...(query.bot ? { bot: query.bot } : {}),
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
      const rows = await viewable(principalId, [...(pinned?.sessions ?? []), ...page.sessions]);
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

    async sessionTails(principalId, ids) {
      const rows = await deps.sessions.getForParticipants(ids.map((sessionId) => ({ sessionId, principalId })));
      const allowed = await viewable(
        principalId,
        rows.filter((row) => row !== null),
      );
      const tails = await deps.sessions.visibleItemsMany(
        allowed.map((row) => row.id),
        principalId,
        ENTRIES_PER_TURN_ESTIMATE + 1,
        { transcript: true },
      );
      return allowed.map(({ id }) => {
        const items = tails.get(id) ?? [];
        const { items: preview, earlier } = windowedTranscript(sinceCleared(items).slice(-ENTRIES_PER_TURN_ESTIMATE), {
          tailTurns: 1,
        });
        return { id, preview, hasEarlier: earlier > 0 || items.length > preview.length };
      });
    },

    async botOverview(tenant, principalId, query) {
      const [ids, approvals, active] = await Promise.all([
        deps.sessions.botOverviewIds(tenant, principalId, query),
        deps.approvals?.all() ?? [],
        deps.runs.activeSessionIds(),
      ]);
      const pending = approvals.filter((record) => record.blocksInput !== false).map((record) => record.sessionId);
      const busy = await deps.sessions.getMany({ ids: pending, threadRefs: active });
      const roots = await deps.sessions.sameScopeAncestors(busy.map((session) => session.threadRef));
      const sessionIds = [...new Set([...ids, ...busy.map((s) => s.id), ...roots.map((s) => s.id)])];
      const rows: Session[] = [];
      for (let before: { activity: number; id: string } | undefined, more = true; more;) {
        const page = await deps.sessions.listParticipantPage(principalId, {
          limit: 200,
          archived: false,
          sessionIds,
          ...(before ? { before } : {}),
          ...(query.surface ? { surface: query.surface } : {}),
        });
        rows.push(...page.sessions);
        before = page.next ?? undefined;
        more = page.next !== null;
      }
      const overview = new Set(ids);
      const sessions = (await decorateSessions(principalId, await viewable(principalId, rows))).filter(
        (s) => overview.has(s.id) || s.working || s.awaitingInput || s.subagents?.running || s.subagents?.waiting,
      );
      const recent = await deps.sessions.visibleItemsMany(
        sessions.filter((s) => overview.has(s.id)).map((s) => s.id),
        principalId,
        LAST_SAID_SCAN,
      );
      return sessions.map((s) => {
        const said = latestShownReply(sinceCleared(recent.get(s.id) ?? []));
        return said ? { ...s, replyPreview: snippet(said, 200) } : s;
      });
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
      const [{ descendants, raised }, active] = await Promise.all([
        approvalsRaisedUnder([root], (ids) => deps.sessions.getMany({ ids, threadRefs: [] })),
        deps.runs.activeSessionIds(),
      ]);
      if (!descendants.length) return [];
      const parents = new Map(descendants.map((d) => [d.id, d.parentId]));
      const working = new Set(active);
      const asking = new Set(raised.map(({ session }) => session.id));
      const live = new Set<string>();
      for (const d of descendants)
        if (working.has(d.threadRef) || asking.has(d.id))
          for (let id = d.id; parents.has(id) && !live.has(id); id = parents.get(id)!) live.add(id);
      const listed = new Set([...descendants.slice(0, MAX_LISTED_CHILDREN).map((d) => d.id), ...live]);
      return decorateSessions(principalId, await deps.sessions.listDescendantsForParticipant(principalId, [...listed]));
    },

    async sessionRows(principalId, ids) {
      const rows = await deps.sessions.getForParticipants(ids.map((sessionId) => ({ principalId, sessionId })));
      const mine = rows.flatMap((row) => (row ? [row] : []));
      return (await viewable(principalId, mine)).map(withoutStoredFacts);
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
      {
        limit = SEARCH_HIT_LIMIT,
        titlesOnly = false,
        room,
        shared = false,
        signal,
      }: Parameters<App["searchSessions"]>[2] = {},
    ) {
      const principalId = viewer.actorId;
      const capped = Math.max(1, Math.min(Math.floor(limit), 100));
      if (titlesOnly) return titleSearchHits(principalId, query, capped, viewer.botActor, room, shared, signal);
      const [hits, titleHits] = await Promise.all([
        deps.sessions.searchEntries(principalId, query, capped, viewer.botActor, room, shared, signal),
        titleSearchHits(principalId, query, capped, viewer.botActor, room, shared, signal),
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
            score: hit.score,
            chatMatches: hit.chatMatches,
          },
        ];
      });
      const bySession = Map.groupBy(entryHits, (hit) => hit.sessionId);
      const ranked = titleHits.flatMap(
        (hit) => bySession.get(hit.sessionId) ?? [{ ...hit, score: hits[0]?.score ?? 0 }],
      );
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

    async updateSession(sessionId, viewer, patch, tenant) {
      const principalId = viewer.actorId;
      const audience = await sessionAudienceFor(viewer);
      if (!audience) return null;
      if (audience.onlySessionId && sessionId !== audience.onlySessionId) return null;
      const shared = !audience.inOwnPrivate;
      const session = await sessionForViewer(sessionId, principalId, shared);
      if (!session || !sessionVisibleTo(viewer, session) || isPrivateWebRoomSession(session, audience)) return null;
      if (shared && session.scopeId !== audience.roomScope) return null;
      if (!(await allowedInRoomAudience(session, audience))) return null;
      const { pinned, ...viewPatch } = patch;
      if (Object.keys(viewPatch).length > 0) {
        await deps.sessions.updateParticipantView(sessionId, principalId, viewPatch);
      }
      if (pinned !== undefined) {
        await (pinned ? pinScopeSession : unpinScopeSession)(tenant, personalScope(principalId), session.id, viewer);
      }
      const updated = await sessionForViewer(sessionId, principalId, shared);
      return (
        updated && {
          ...withoutStoredFacts(updated),
          canContinue: await canContinueOnWeb(principalId, updated),
        }
      );
    },

    async listScopePins(tenant, rawScope, viewer, opts): Promise<ScopePinsView | null> {
      const scope = validPinScope(rawScope);
      if (!scope || !(await canReadPinScope(tenant, viewer, scope))) return null;
      const audience = await sessionAudienceFor(viewer);
      if (!audience) return null;
      const [byScope, canPin] = await Promise.all([
        pinnedSessionsForViewer(tenant, [scope], viewer, audience, opts?.limit),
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

    pinScopeSession,
    unpinScopeSession,

    async detachSession(sessionId, principalId) {
      const detach = async () => {
        const session = await sessionForViewer(sessionId, principalId);
        if (!session?.parentSessionId || !(await principalCanWriteScope(principalId, session.scopeId))) return null;
        await deps.sessions.setParentSession(sessionId, null);
        return { detached: true as const };
      };
      return deps.advisoryLock.withLock("session-tree-admission", detach);
    },

    async clearMainChat(tenant, sessionId, principalId) {
      const session = await sessionForViewer(sessionId, principalId);
      if (!session || !ownsMainChat(principalId, session, session.personaId)) return null;
      const busy = async () => {
        const [runs, approvals, goals] = await Promise.all([
          deps.runs.inFlightForThread(session.threadRef),
          deps.approvals?.selectEntries({ where: { field: "sessionId", anyOfFold: [session.id] } }),
          deps.sessions.goals([session.id]),
        ]);
        return Boolean(runs.length || approvals?.length || openGoal(goals.get(session.id)));
      };
      const carry = async () => {
        const { speakers, credentials, lastUserAt } = await deps.sessions.screeningState(tenant, session.id, true);
        return {
          ...(speakers.length || credentials.length ? { environmentLabels: { speakers, credentials } } : {}),
          ...(lastUserAt !== undefined ? { lastUserAt } : {}),
        };
      };
      const result = await deps.sessions.appendClear(
        tenant,
        { sessionId: session.id },
        { text: MAIN_CHAT_CLEARED, busy, carry },
      );
      return { cleared: result === "cleared" };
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
      return deps.orchestrator.regenerateTitle(sessionId, principalId);
    },

    async suggestNextPrompt(tenant, sessionId, principalId) {
      if (!(await sessionForViewer(sessionId, principalId))) return null;
      return deps.orchestrator.suggestNextPrompt(tenant, sessionId, principalId);
    },

    async forkSession(sessionId, principalId, opts) {
      if (!(await sessionForViewer(sessionId, principalId))) return null;
      const source = await deps.sessions.get(sessionId);
      if (!source || source.ephemeral) return null;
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
      await deps.sessions.addParticipant(forked.id, principalId);
      const sourceTitle = source.title?.trim();
      if (sourceTitle) await deps.sessions.updateTitle(forked.id, `${sourceTitle} (fork)`);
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
    },

    async spawnSession(principalId, opts) {
      const scope = isSharedChatScope(opts.scopeId) ? scopeId("personal", principalId) : opts.scopeId;
      const parsed = parseScopeId(scope);
      if (parsed.kind === "personal") {
        if (!samePerson(parsed.ref, principalId)) return null;
      } else if (!(await principalCanAccessCurrentScope(principalId, scope))) {
        return null;
      }
      const threadRef = opts.threadRef ?? `web:${principalId}:${randomUUID()}`;
      let kind: "group" | "channel" | "dm" = "dm";
      if (parsed.kind === "group") kind = "group";
      else if (parsed.kind === "channel") kind = "channel";
      const session = await deps.sessions.getOrCreateByThread(threadRef, kind, scope, undefined, "web");
      if (opts.threadRef && (session.type !== kind || session.scopeId !== scope || session.parentSessionId))
        return null;
      await deps.sessions.addParticipant(session.id, principalId);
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
    },

    async deleteEphemeralSession(tenant, threadRef, principalId) {
      const session = await deps.sessions.getByThread(threadRef);
      if (!session?.ephemeral) return { deleted: false, reason: "not_found" };
      const visible = await sessionForViewer(session.id, principalId);
      if (!visible) return { deleted: false, reason: "not_found" };
      await deps.sessions.markEphemeralExpired(tenant, session.id);
      await stopThreadsRuns(tenant, deps.runs, deps.signals, [threadRef]);
      await waitForNoRunningRuns(tenant, deps.runs, [threadRef], STOP_RUN_WAIT_MS).catch((err: unknown) =>
        reportFailure("ephemeral.delete.wait", err),
      );
      const { outcome } = await deps.sessions.deleteSessions([session.id], { scopeId: session.scopeId });
      return outcome === "deleted" ? { deleted: true } : { deleted: false, reason: outcome };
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
          async (id: string) => {
            const session = await deps.sessions.get(id);
            if (!session?.ephemeral) return;
            if (await deps.sessions.deleteSession(session.id)) purged++;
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
      const liveDependents = await deps.sessions.dependentsOf(tenant, sessionId);
      const { outcome } = await deps.sessions.deleteSessions(
        [...liveDependents, session].map((s) => s.id),
        { scopeId: session.scopeId },
      );
      if (outcome !== "deleted") return outcome;
      h.recordAudit({
        at: Date.now(),
        principalId,
        action: "session.delete",
        resource: sessionId,
        scopeLabel: session.scopeId,
        detail: `dependents=${liveDependents.length}`,
      });
      return "deleted";
    },

    async discardSession(sessionId, principalId) {
      const session = await sessionForViewer(sessionId, principalId);
      if (!session) return false;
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
      await deps.acl.grant(tenant, g);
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
      await deps.acl.revoke(tenant, ownerScopeId, ref, granteeScopeId);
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
      if (!(await h.administersScope(actorId, targetScopeId)))
        throw new AdminError(403, "only an org admin or owner can promote a skill org-wide");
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

    administersScope: h.administersScope,

    canManageArtifactHome(homeScopeId, createdBy, principalId) {
      return principalManagesArtifactHome(homeScopeId, createdBy, principalId);
    },

    artifactGrantPermission(ownerScopeId, ref, principalId) {
      return h.artifactGrantPermission(ownerScopeId, ref, principalId);
    },

    async getArtifactHome(tenant, type, idOrName): Promise<ArtifactHome | null> {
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
      if (type === "meeting") {
        const m = isUuid(idOrName) ? await deps.sessions.getMeeting(tenant, idOrName.toLowerCase()) : null;
        const event = m?.calendar.calendar === "found" ? m.calendar.event : null;
        return m
          ? {
              id: m.id,
              ownerScopeId: meetingResource(m).ownerScopeId,
              createdBy: m.owner,
              grantRef: meetingResource(m).ref,
              ...(event ? { name: event.title } : {}),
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
            createdInScope: d.createdInScope,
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
      if (type === "cron" || type === "meeting")
        throw new Error(`moving a ${type}'s home isn't supported — share it instead (add a grant)`);
      if (type === "file" && !holdsItsFiles(toScope))
        throw new Error("a file's home can only move into a persona — share it instead (add a grant)");
      if (type === "skill") {
        const skill = await deps.skills.get(id);
        if (!skill) throw new Error(`unknown skill: ${id}`);
        await deps.skills.move(id, toScope);
        if (skill.scopeId !== toScope) await deps.acl.rehome(tenant, encodeRef(skillRef(id)), skill.scopeId, toScope);
      } else {
        const file = await deps.files.get(id);
        if (!file) throw new Error(`no Files record "${id}"`);
        if (file.ownerScopeId !== toScope) await deps.acl.rehome(tenant, id, file.ownerScopeId, toScope);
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
      const allowedShared =
        (kind === "channel" || kind === "group") &&
        opts?.botActor !== true &&
        (await principalCanManageScope(actorId, scopeIdValue));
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
