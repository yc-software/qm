import type { MergeQuestionStore } from "../auto-pilot/merge-questions.ts";
import type { ReviewStore } from "../auto-pilot/review.ts";
import type { AskReviewer } from "../auto-pilot/service.ts";
import type { PersonaHandover } from "../personas/persona-handover.ts";
import type { Tenant } from "../tenants/context.ts";
import type { PersonaService } from "../personas/persona-service.ts";
import type { TeamStore } from "../teams/teams.ts";
import type { CronScriptTrial } from "../cron/script.ts";
import type { ExternalSlackPolicies } from "../resolution/external-slack.ts";
import type { Mailer } from "../../plugins/chassis/src/resend.ts";
import type { AppInvitation } from "../deploy/email-access.ts";
import type { SeededApp } from "../deploy/seeded-apps.ts";
import type { AdmittedWork } from "../util/admitted-work.ts";
import type { EventBus, SubscribeOptions } from "../util/event-bus.ts";
import type { RunStreamEvent } from "../runs/run-stream-events.ts";
import type { ResourceSearchStore, ResourceSearchHit } from "../search/resource-search.ts";
import type { ModelOverlayStore } from "../model/model-overlay-store.ts";
import type { SwarmService } from "../swarms/swarm-service.ts";
import type {
  CommandApprovalGrant,
  DeliveryProvenance,
  Grant,
  PendingApproval,
  PendingApprovalRecord,
  Permission,
  Principal,
  ScopeId,
  Session,
  TurnRequest,
  TurnResult,
  TurnRuntime,
} from "../types.ts";
import type { Readable } from "node:stream";
import {
  fileEtag,
  type FileArtifact,
  type FileArtifactStore,
  type ListOwnedOptions,
} from "../files/file-artifact-store.ts";
import type { ByteRange } from "../files/durable-byte-store.ts";
import type { IdentityService } from "../identity/identity-service.ts";
import type { UserStore } from "../identity/user-store.ts";
import type { SessionSearchRoom, SessionStore, TranscriptItem } from "../sessions/session-store.ts";
import type { Item } from "../sessions/items.ts";
import { type Sandbox } from "../sandbox/sandbox.ts";
import type { ProcessRegistry } from "../processes/process-registry.ts";
import type { MonitorStore } from "../monitors/monitor-store.ts";
import type { EngagedRegistry } from "../wake/engaged-registry.ts";
import type { Orchestrator } from "../core/orchestrator.ts";
import type { Run, RunDeliveryState, RunStore } from "../runs/run-store.ts";
import type { GoalView, ReasoningBlock, TurnStream } from "../runs/turn-stream.ts";
import type { SessionStateBus, SessionStateEvent } from "../runs/session-state-bus.ts";
import type { LedgerEventBus, OwnedLedgerEvent } from "../loops/ledger-events.ts";
import type { RunActivityEntry, RunActivityStore } from "../runs/run-activity-store.ts";
import type { RunSignal, RunSignalStore, SteerResult } from "../runs/run-signal-store.ts";
import type { CustomProviderStore, ModelCredentialStore } from "../model/model-credential-store.ts";
import type { UserModelCredentialStore } from "../model/user-model-credential-store.ts";
import type { McpServerStore } from "../mcp/mcp-server-store.ts";
import type { McpToolService } from "../mcp/mcp-tool-service.ts";
import type { AclStore } from "../acl/acl-store.ts";
import type { SkillStore, Skill, SkillResolution } from "../skills/skill-store.ts";
import type { SkillPack, NewSkillPack, SkillPackStore } from "../skills/skill-pack-store.ts";
import type { SkillPackFetcher } from "../skills/pack-fetcher.ts";
import { type IngestPlan, type ImportResult } from "../skills/ingest.ts";
import { type SkillBundleStore } from "../skills/skill-bundle-store.ts";
import type { AuditLog } from "../audit/audit-log.ts";
import type { CapabilityClaims, ScopeAuthorizationClaims } from "../auth/capability-token.ts";
import type { ScopedConfigStore } from "../resolution/config-store.ts";
import { type AdminService } from "../admin/admin-service.ts";
import type { CronStore, CreateCronInput, CronPatch } from "../cron/cron-store.ts";
import type { WatchCheck } from "../auto-pilot/pull-watch.ts";
import type { CronFireRecord } from "../cron/fire-store.ts";
import type { WebhookStore, WebhookEvent, CreateWebhookInput, WebhookPatch } from "../webhooks/webhook-store.ts";
import type { DeliveryStore } from "../delivery/delivery-store.ts";
import type {
  ChannelMembership,
  ChannelResolution,
  DirectoryChannel,
  DirectoryMember,
  DirectoryMeta,
  DirectoryStore,
  GroupMembership,
  RecipientResolution,
} from "../directory/directory-store.ts";
import type { Delivery, Destination, OutgoingAttachment } from "../types.ts";
import type { Cron, CronFireLogEntry, CronFireNote, CronOrigin, TriggerBase, Webhook } from "../triggers/types.ts";
import type { ReachResolution, ReachTarget } from "../reach/reach.ts";
import type { SurfaceContextQuery, SurfaceContextRequest, SurfaceContextResult } from "../reach/reach.ts";
import type {
  ActiveThread,
  CachedMessage,
  ContainerSummary,
  IngestEvent,
  ReadMessagesOpts,
  SearchOpts,
  SurfaceCache,
  SurfaceSource,
} from "../surface-cache/surface-cache.ts";
import { type TriggerBot, type ChannelPolicy, type ChannelPolicyStore } from "../surface-cache/channel-policy-store.ts";
import { type AmbientDecision } from "../surface-cache/ambient-judge.ts";
import type { BeforeCommit } from "../surface-cache/types.ts";
import type { SurfaceRegistry } from "../surfaces/registry.ts";
import type { AmbientJudgmentStore } from "../surface-cache/ambient-judgment-store.ts";
import type { AckEmojiPickStore } from "../surface-cache/ack-emoji-pick-store.ts";
import { isPublicApp, lentConnectors, type PublishedApp, type AppDraft } from "../deploy/deploy-store.ts";
import type { DeploymentLayerRuntime } from "../deployment/load-layer.ts";
import { type ArtifactHome, type ArtifactType, type ShareAccess, type SkillEditor } from "./artifact-share.ts";
import type { ResourceKind } from "../acl/resource-ref.ts";
import type {
  DeployService,
  DeployInput,
  RedeployInput,
  Reach,
  ReachOptions,
  AppGrantee,
  AppActor,
  SigningAppActor,
} from "../deploy/deploy-service.ts";
import { type DurableMap } from "../persistence/durable-map.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import type { Environment, EnvironmentAttachment, EnvironmentStore } from "../environments/environment-store.ts";
import type { ModelProviderAvailability } from "../model/pi-models.ts";
import type { RuntimeChoice } from "../agent/agent.ts";
import type { Icon } from "../util/icon.ts";
import type { ManagedGroups, SharedChats } from "../sessions/shared-chat.ts";
import type { CoreSearch } from "../search/core-search.ts";
import type { ErrorLog } from "../admin/error-log.ts";

interface AppVersionView {
  version: number;
  createdAt: number;
  commit?: string;
  parentCommit?: string;
}

export interface AppView {
  id: string;
  ownerScopeId: ScopeId;
  createdBy: string;
  createdInScope?: ScopeId;
  name?: string;
  displayName?: string;
  icon?: Icon;
  currentVersion: number;
  appliedVersion?: number;
  status: PublishedApp["status"];
  alwaysOn?: boolean;
  embedAncestors?: string[];
  thumbnailAt?: number;
  connectors?: string[];
  public: boolean;
  lastAccessAt?: number;
  createdAt?: number;
  updatedAt?: number;
  versions: AppVersionView[];
}

export interface ViewerApp extends AppView {
  permission: Permission;
  webUrl?: string;
  gitUrl?: string;
}

export function appView(d: PublishedApp): AppView {
  const versions = d.versions.map(({ version, createdAt, commit, parentCommit }) => ({
    version,
    createdAt,
    ...(commit ? { commit } : {}),
    ...(parentCommit ? { parentCommit } : {}),
  }));
  const connectors = lentConnectors(d);
  return {
    id: d.id,
    ownerScopeId: d.ownerScopeId,
    createdBy: d.createdBy,
    ...(d.createdInScope ? { createdInScope: d.createdInScope } : {}),
    ...(d.name ? { name: d.name } : {}),
    ...(d.displayName ? { displayName: d.displayName } : {}),
    ...(d.icon ? { icon: d.icon } : {}),
    currentVersion: d.currentVersion,
    ...(d.appliedVersion !== undefined ? { appliedVersion: d.appliedVersion } : {}),
    status: d.status,
    ...(d.alwaysOn ? { alwaysOn: true } : {}),
    ...(d.embedAncestors?.length ? { embedAncestors: d.embedAncestors } : {}),
    ...(d.thumbnailAt !== undefined ? { thumbnailAt: d.thumbnailAt } : {}),
    ...(connectors.length ? { connectors } : {}),
    public: isPublicApp(d),
    ...(d.lastAccessAt !== undefined ? { lastAccessAt: d.lastAccessAt } : {}),
    ...(versions[0] ? { createdAt: versions[0].createdAt } : {}),
    ...(versions.at(-1) ? { updatedAt: versions.at(-1)!.createdAt } : {}),
    versions,
  };
}
interface ReachNowInput {
  tenant: Tenant;
  senderId: string;
  senderScope: ScopeId;
  sessionId?: string;
  text?: string;
  recipient?: string;
  channel?: string;
  participants?: readonly string[];
  threadTs?: string;
  unfurlLinks?: boolean;
  attachments?: OutgoingAttachment[];
  react?: { messageTs: string; emoji: string };
  delete?: { messageTs: string };
  edit?: { messageTs: string };
  currentDestination?: Destination;
  turn?: { surface?: string; liveReplies?: boolean };
}
export type ReachNowResult =
  | {
      ok: true;
      delivery: Delivery;
      recipient?: { principalId: string; displayName: string };
      channel?: { channelId: string; name: string };
      group?: { groupId: string };
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409 | 502;
      error: string;
      message: string;
      candidates?: Array<Record<string, string>>;
    };

export interface CronCopy {
  id: string;
  owner: string;
  status: "on" | "paused" | "edited";
  deliversTo?: string;
}

export type VisibleCron = Cron & { scopeName?: string; copies?: CronCopy[]; sharedBy?: string };

export type CronEditor = Pick<CapabilityClaims, "actorId" | "runId" | "botActor">;

export type SessionViewer = Pick<CapabilityClaims, "actorId" | "botActor"> | CapabilityClaims;

export interface ChatMembers {
  members: Array<{ principalId: string; displayName: string; avatarUrl?: string; owner?: true }>;
  canAdd: boolean;
  canRemove: boolean;
}

type ChatMembersMutation =
  | { status: "ok"; chat: ChatMembers | null }
  | { status: "confirm_audience"; gains: Array<{ principalId: string; displayName: string }> }
  | { status: "not_found" | "forbidden" | "invalid_member" };

export interface AppGitUrl {
  url: string;
  permission: "read" | "write";
}

export type AppGitCaller = Pick<CapabilityClaims, "actorId" | "botActor" | "ephemeral"> | CapabilityClaims;

export interface AppGitUrlOptions {
  secret: string;
  baseUrl: string;
  ttlMs?: number;
}

interface AppGitAccessScope {
  scopeId?: ScopeId;
  scopeVersion?: string;
  botActor?: true;
  attestedRoomActor?: true;
}

interface SessionBackgroundView {
  jobs: Array<{ processId: string; command: string; purpose?: string; startedAt: number; expiresAt: number }>;
  watches: Array<{
    id: string;
    processId: string;
    command: string;
    pattern?: string;
    instructions?: string;
    createdAt: number;
    expiresAt: number;
    lastFiredAt?: number;
  }>;
  crons: Array<{
    id: string;
    title?: string;
    nextFireAt?: number;
    lastFire?: { firedAt: number; status?: CronFireLogEntry["status"] };
  }>;
}

interface SessionBackgroundOutput {
  chunk: string;
  cursor: number;
  state: "running" | "exited";
  exitCode?: number;
}

interface TranscriptWindow {
  tailTurns?: number;
  sinceSeq?: number;
  beforeSeq?: number;
}

export type ScopePinResult =
  | { status: "ok"; scopeId: ScopeId; sessionId: string; pinned: boolean }
  | { status: "invalid"; message: string }
  | { status: "forbidden" | "not_found" };

export interface ScopePinsView {
  scopeId: ScopeId;
  canPin: boolean;
  sessions: Session[];
}

export interface SessionPinView {
  id: string;
  text?: string;
  entrySeq?: number;
  preview?: string;
  addedBy: string;
  createdAt: number;
}

type PinItemResult = { pin: SessionPinView } | { error: "not_found" | "bad_entry" | "limit" };

export interface SessionSearchHit {
  sessionId: string;
  title: string | null;
  scopeId: string;
  channelName?: string;
  surface?: string;
  seq: number;
  entryType: string;
  author?: string;
  snippet: string;
  createdAt: number;
  archived?: boolean;
  score?: number;
  chatMatches?: number;
}

export interface App {
  tenantFor: import("../tenants/lookup.ts").TenantLookup["tenantFor"];
  swarms?: SwarmService;
  personas?: PersonaService;
  personaHandover?: PersonaHandover;
  turn(req: TurnRequest, replay?: { signalDedupKey: string }, queue?: RunStore["enqueue"]): Promise<TurnResult>;
  getApproval(
    requestId: string,
    viewer?: string,
  ): Promise<
    | (Omit<PendingApprovalRecord, "call" | "classifiedAttachments" | "allowedInputBy" | "cardBatch"> & {
        batch?: PendingApproval[];
        requestId: string;
        grantCovers?: string;
        grantCaution?: string;
        executesOnApprove?: boolean;
        call?: PendingApproval["call"];
      })
    | null
  >;
  subscribeSessionStates(cb: (event: SessionStateEvent) => void | Promise<void>, opts?: SubscribeOptions): () => void;
  subscribeLedgerEvents(cb: (event: OwnedLedgerEvent) => void | Promise<void>, opts?: SubscribeOptions): () => void;
  listSessionApprovals(tenant: Tenant, sessionId: string, viewer: string): Promise<PendingApproval[]>;
  pendingApprovalForThread(threadRef: string, viewer?: string): Promise<TurnResult | null>;
  subscribeRun(runId: string, listener: (event: RunStreamEvent) => void, onResync?: () => void): () => void;
  syncRunStream(runId: string, offset: number, reasoning: Record<string, number>): void;
  getRun(
    runId: string,
    viewer?: string,
  ): Promise<{
    status: Run["status"];
    attempt: number;
    result: TurnResult | null;
    input?: {
      runId: string;
      seq: number | null;
      text: string;
      createdAt: number;
      speakerId?: string;
      speaker?: string;
      attachments?: Array<{ name: string; mimetype: string; sizeBytes: number }>;
    };
    goal?: GoalView;
    runtime?: TurnRuntime;
    partial?: string;
    partialStartOffset?: number;
    alive?: boolean;
    stale?: boolean;
    replying?: boolean;
    replyComplete?: boolean;
    firstBlock?: string;
    firstBlockClosed?: boolean;
    surfacePosted?: boolean;
    activity?: RunActivityEntry[];
    reasoning?: ReasoningBlock[];
    startedAt: number | null;
    finishedAt: number | null;
  } | null>;
  getRunToolItems(runId: string, viewer?: string, afterSeq?: number): Promise<Item[]>;
  activeRunForThread(
    threadRef: string,
    viewer?: string,
  ): Promise<{ runId: string; queued?: Array<{ runId: string; text: string; hasAttachments?: boolean }> } | null>;
  editQueuedRun(
    runId: string,
    text: string,
    expectedText: string,
    viewer?: string,
  ): Promise<{ edited: boolean; reason?: string }>;
  withdrawRun(runId: string, viewer?: string): Promise<{ withdrawn: boolean; reason?: string }>;
  signalRun(
    tenant: Tenant,
    runId: string,
    signal: RunSignal & { tree?: boolean; remark?: boolean },
    viewer?: string,
  ): Promise<{ accepted: boolean; reason?: string; why?: string; queuedRunId?: string; replayed?: boolean }>;
  replayOrphanedRunSignals(runId: string): Promise<void>;
  steerRun(run: Run, signal: RunSignal): Promise<SteerResult>;
  resolveDedupedSteer(dedupeKey: string, threadRef: string): Promise<SteerResult | { mismatch: true } | undefined>;
  getSession(
    sessionId: string,
    window?: TranscriptWindow,
  ): Promise<{ session: Session; items: TranscriptItem[]; earlierItems?: number; pins?: SessionPinView[] } | null>;
  getSessionForViewer(
    sessionId: string,
    viewer: SessionViewer,
    window?: TranscriptWindow,
  ): Promise<{
    session: Session;
    items: TranscriptItem[];
    earlierItems?: number;
    pins?: SessionPinView[];
    goal?: GoalView;
    runtime?: TurnRuntime;
    latestPromptAt?: number;
  } | null>;
  canViewSessionSnapshot(sessionId: string, principalId: string): Promise<boolean>;
  getSessionItemForViewer(sessionId: string, principalId: string, seq: number): Promise<{ item: Item } | null>;
  pinConversationItem(
    threadRef: string,
    addedBy: string,
    pin: { text?: string; entrySeq?: number },
  ): Promise<PinItemResult>;
  listConversationPins(threadRef: string, reader: string): Promise<SessionPinView[] | null>;
  unpinConversationItem(threadRef: string, pinId: string): Promise<boolean | null>;
  listSessions(viewer: SessionViewer): Promise<Session[]>;
  listSessionPage(principalId: string, query: SessionPageQuery): Promise<SessionPageResult>;
  sessionTails(
    principalId: string,
    ids: string[],
  ): Promise<Array<{ id: string; preview: TranscriptItem[]; hasEarlier: boolean }>>;
  botOverview(tenant: Tenant, principalId: string, query: { surface?: string }): Promise<Session[]>;
  sideChats(principalId: string, sessionId: string): Promise<Session[] | null>;
  expandSideChat(principalId: string, sessionId: string): Promise<Session | null>;
  sessionChildren(principalId: string, sessionId: string): Promise<Session[] | null>;
  sessionRow(principalId: string, ref: { id?: string; threadRef?: string }): Promise<Session | null>;
  sessionRows(principalId: string, ids: readonly string[]): Promise<Session[]>;
  searchResources(
    tenant: Tenant,
    principalId: string,
    query: string,
  ): Promise<{ hits: ResourceSearchHit[]; failed: string[]; limited: string[] }>;
  searchConversations: CoreSearch["search"];
  searchSessions(
    viewer: Pick<CapabilityClaims, "actorId" | "botActor">,
    query: string,
    opts?: { limit?: number; titlesOnly?: boolean; room?: SessionSearchRoom; shared?: boolean; signal?: AbortSignal },
  ): Promise<SessionSearchHit[]>;
  search: CoreSearch["search"];
  sessionBackground(sessionId: string, viewer: string): Promise<SessionBackgroundView | null>;
  readSessionBackgroundOutput(
    sessionId: string,
    processId: string,
    viewer: string,
    sinceCursor: number,
  ): Promise<SessionBackgroundOutput | null>;
  listContexts(principalId: string): Promise<ContextSummary[]>;
  updateSession(
    sessionId: string,
    viewer: SessionViewer,
    patch: {
      title?: string | null;
      archived?: boolean;
      pinned?: boolean;
      color?: string | null;
      readAt?: number;
    },
    tenant: Tenant,
  ): Promise<Session | null>;
  listScopePins(
    tenant: Tenant,
    scopeId: ScopeId,
    viewer: SessionViewer,
    opts?: { limit?: number },
  ): Promise<ScopePinsView | null>;
  listScopePinsBatch(
    tenant: Tenant,
    scopes: readonly ScopeId[],
    viewer: SessionViewer,
  ): Promise<Map<ScopeId, Session[]>>;
  pinScopeSession(tenant: Tenant, scopeId: ScopeId, sessionId: string, viewer: SessionViewer): Promise<ScopePinResult>;
  unpinScopeSession(
    tenant: Tenant,
    scopeId: ScopeId,
    sessionId: string,
    viewer: SessionViewer,
  ): Promise<ScopePinResult>;
  regenerateTitle(sessionId: string, principalId: string): Promise<{ title: string | null } | null>;
  suggestNextPrompt(
    tenant: Tenant,
    sessionId: string,
    principalId: string,
  ): Promise<{ suggestion: string | null } | null>;
  detachSession(sessionId: string, principalId: string): Promise<{ detached: true } | null>;
  clearMainChat(tenant: Tenant, sessionId: string, principalId: string): Promise<{ cleared: boolean } | null>;
  cancelSessionGoal(
    sessionId: string,
    principalId: string,
  ): Promise<{ cancelled: true } | { cancelled: false; reason: "no_open_goal" | "busy" } | null>;
  resumeSessionGoal(
    sessionId: string,
    principalId: string,
  ): Promise<{ resumed: true; goal: GoalView } | { resumed: false; reason: "no_open_goal" | "busy" } | null>;
  spawnSession(
    principalId: string,
    opts: { scopeId: ScopeId; title?: string; threadRef?: string },
  ): Promise<{ session: Session } | null>;
  deleteSession(
    tenant: Tenant,
    sessionId: string,
    principalId: string,
    signOff: (summary: string) => Promise<boolean>,
  ): Promise<"deleted" | "not_found" | "in_flight" | "held">;
  discardSession(sessionId: string, principalId: string): Promise<boolean>;
  deleteEphemeralSession(
    tenant: Tenant,
    threadRef: string,
    principalId: string,
  ): Promise<{ deleted: true } | { deleted: false; reason: "not_found" | "in_flight" }>;
  purgeExpiredEphemeralSessions(cutoffMs: number, opts?: { deadline?: number; stop?: () => boolean }): Promise<number>;
  sessionParticipants(sessionId: string, principalId: string): Promise<ChatMembers | null>;
  suggestedPeople(tenant: Tenant, principalId: string, limit: number): Promise<DirectoryMember[]>;
  addSessionParticipants(
    tenant: Tenant,
    sessionId: string,
    principalId: string,
    memberIds: readonly string[],
    audience?: readonly string[],
  ): Promise<ChatMembersMutation>;
  removeSessionParticipant(
    tenant: Tenant,
    sessionId: string,
    principalId: string,
    memberId: string,
  ): Promise<ChatMembersMutation>;
  entersSharedChat(threadRef: string): Promise<boolean>;
  forkSession(
    sessionId: string,
    principalId: string,
    opts?: { upToSeq?: number; sideChat?: { entrySeq: number; quote: string; occurrence: number } },
  ): Promise<{ session: Session; items: Item[] } | null>;
  listFilesForViewer(
    tenant: Tenant,
    principalId: string,
    opts?: ListOwnedOptions,
    inScope?: ScopeId,
    ownScopeBotWork?: boolean,
    capability?: CapabilityClaims | null,
    withEtag?: boolean,
  ): Promise<FileListPage>;
  uploadFileForViewer(
    tenant: Tenant,
    principalId: string,
    input: { scopeId?: ScopeId; name: string; mimetype?: string; data: AsyncIterable<Uint8Array> },
  ): Promise<FileListItem | null>;
  editFileForViewer(
    tenant: Tenant,
    id: string,
    principalId: string,
    ifMatch: string | undefined,
    impersonatedBy?: string,
    verifySession?: () => Promise<boolean>,
  ): Promise<
    | FileEditRefusal
    | ((data: AsyncIterable<Uint8Array>) => Promise<{ file: FileListItem; etag: string } | FileEditRefusal>)
  >;
  listScopeResources(tenant: Tenant, principalId: string, scope: ScopeId): Promise<ScopeResources | null>;
  loopAdministration(
    actor: Pick<CapabilityClaims, "actorId" | "botActor">,
    loops: readonly Pick<TriggerBase, "owner" | "ownerScopeId" | "botActor">[],
    scopeManagers?: boolean,
  ): Promise<boolean[]>;
  cronAdministration(
    tenant: Tenant,
    actor: Pick<CapabilityClaims, "actorId" | "botActor">,
    crons: readonly Cron[],
  ): Promise<boolean[]>;
  managesScope(principalId: string, scope: ScopeId): Promise<boolean>;
  currentScopeMembers(scope: ScopeId): Promise<Principal[] | undefined>;
  isCurrentSharedScopeMember(principalId: string, scope: ScopeId): Promise<boolean>;
  isOpenScopeMember(principalId: string, scope: ScopeId): Promise<boolean>;
  membershipControlsScope(scope: ScopeId): Promise<boolean>;
  roomAudience(
    capability: CapabilityClaims,
  ): Promise<{ internalRoom: boolean; members: Principal[]; publicRoom?: boolean }>;
  canReadRoomSession(session: Session, capability: CapabilityClaims, members: readonly Principal[]): Promise<boolean>;
  authorizesCapabilityScope(claims: ScopeAuthorizationClaims): Promise<boolean>;
  authorizesAudienceScope(capability: CapabilityClaims, roomScope: ScopeId): Promise<boolean>;
  sharedResourceForViewer(
    tenant: Tenant,
    resource: { ownerScopeId: ScopeId; ref: string },
    principalId: string,
    capability?: CapabilityClaims | null,
  ): Promise<boolean>;
  sharedRefsForViewer(
    tenant: Tenant,
    kind: ResourceKind,
    principalId: string,
    capability?: CapabilityClaims | null,
  ): Promise<{ ownerScopeId: ScopeId; id: string }[]>;
  fileForViewer(
    tenant: Tenant,
    id: string,
    principalId: string,
    ownScopeBotWork: boolean,
    capability?: CapabilityClaims | null,
    withEtag?: boolean,
  ): Promise<FileListItem | null>;
  openFileForViewer(
    tenant: Tenant,
    id: string,
    principalId: string,
    ownScopeBotWork: boolean,
    range?: (sizeBytes: number, etag: string) => ByteRange | undefined,
    capability?: CapabilityClaims | null,
    withEditing?: boolean,
  ): Promise<OpenedFile | null>;
  fileOpenerForViewer(
    tenant: Tenant,
    principalId: string,
    ownScopeBotWork: boolean,
    capability?: CapabilityClaims | null,
    preloadIds?: readonly string[],
    roomAudience?: () => Promise<{ internalRoom: boolean; audienceSets: Set<ScopeId>[] }>,
  ): ((
    id: string,
    range?: (sizeBytes: number, etag: string) => ByteRange | undefined,
  ) => Promise<OpenedFile | null>) & {
    canView(id: string): Promise<boolean>;
  };
  grant(tenant: Tenant, g: Grant, opts?: { notify?: boolean }): Promise<void>;
  revokeGrant(
    tenant: Tenant,
    ownerScopeId: ScopeId,
    ref: string,
    granteeScopeId: ScopeId,
    revokedBy: string,
  ): Promise<void>;
  grantees(tenant: Tenant, ownerScopeId: ScopeId, ref: string): Promise<ShareAccess[]>;
  promoteSkill(id: string, targetScopeId: ScopeId, actorId: string, personAuthority: boolean): Promise<Skill>;
  belongsToScope(principalId: string, scope: ScopeId): Promise<boolean>;
  belongsToScopes(tenant: Tenant, principalId: string, scopes: readonly ScopeId[]): Promise<Map<ScopeId, boolean>>;
  isOrgAdmin(principalId: string): Promise<boolean>;
  administersScope(principalId: string, scope: ScopeId): Promise<boolean>;
  canManageArtifactHome(homeScopeId: ScopeId, createdBy: string, principalId: string): Promise<boolean>;
  artifactGrantPermission(ownerScopeId: ScopeId, ref: string, principalId: string): Promise<Permission | null>;
  getArtifactHome(tenant: Tenant, type: ArtifactType, idOrName: string): Promise<ArtifactHome | null>;
  moveArtifactHome(tenant: Tenant, type: ArtifactType, id: string, toScope: ScopeId, movedBy: string): Promise<void>;
  getSoul(
    scopeId: ScopeId,
    reader: { actorId: string; ownScopeBotWork: boolean },
  ): {
    scopeId: ScopeId;
    soul: string | null;
    soulVersion: number;
    orgScopeId: ScopeId;
    orgSoul: string | null;
    orgSoulVersion: number;
    effectiveSoul: string;
  };
  updateSoul(
    scopeId: ScopeId,
    content: string,
    actorId: string,
    opts?: { botActor?: boolean; expectedVersion?: number; sessionId?: string },
  ): Promise<number>;
  createCron(input: CreateCronInput, trial?: CronScriptTrial, watchCheck?: WatchCheck): Promise<Cron>;
  delegatedWatchOrigin(claims: CapabilityClaims): Promise<string | undefined | null>;
  getCron(id: string): Promise<Cron | null>;
  listCrons(ids?: readonly string[]): Promise<Cron[]>;
  scopedCrons(scope: ScopeId, id?: string): Promise<Cron[]>;
  visibleCronForViewer(principalId: string, cron: Cron, capability?: CapabilityClaims): Promise<boolean>;
  listCronsForViewer(
    principalId: string,
    capability?: CapabilityClaims,
  ): Promise<{ owned: VisibleCron[]; visible: VisibleCron[] }>;
  shareCron(id: string, recipient: string, by: string): Promise<{ copy: Cron; existed: boolean; note?: string }>;
  cronOrigin(cron: Cron): Promise<CronOrigin>;
  cronCopies(id: string): Promise<CronCopy[]>;
  cronSharing(cron: VisibleCron): Promise<VisibleCron>;
  unshareCron(id: string, recipient: string): Promise<void>;
  updateCron(id: string, patch: CronPatch, by: CronEditor, trial?: CronScriptTrial): Promise<Cron | null>;
  deleteCron(id: string, by: CronEditor): Promise<void>;
  setCronEnabled(id: string, enabled: boolean): Promise<void>;
  setCronFireNote(id: string, note: CronFireNote, by: CronEditor): Promise<"applied" | "superseded" | "missing">;
  listCronFires(id: string, opts?: { limit?: number }): Promise<{ runs: CronFireLogEntry[]; total: number }>;
  cronFiresByThreadRefs(threadRefs: readonly string[]): Promise<CronFireRecord[]>;
  latestCronFireForThread(id: string, threadRef: string): Promise<CronFireLogEntry | undefined>;

  setCronDestination(id: string, destination: Destination | undefined, by: CronEditor): Promise<Cron | null>;
  createWebhook(input: CreateWebhookInput): Promise<Webhook>;
  getWebhook(id: string): Promise<Webhook | null>;
  listWebhookEvents(id: string, viewer: string): Promise<Array<WebhookEvent & { sessionId?: string }>>;
  listWebhooks(): Promise<Webhook[]>;
  setWebhookEnabled(
    id: string,
    enabled: boolean,
    sharedPause?: { webhook: Pick<Webhook, "ownerScopeId" | "owner">; editorId: string },
  ): Promise<void>;
  updateWebhook(id: string, patch: WebhookPatch): Promise<Webhook | null>;
  pendingDeliveries(type: string, claimMs?: number): Promise<Delivery[]>;
  enqueueDelivery(input: {
    destination: Destination;
    text: string;
    idempotencyKey: string;
    provenance?: DeliveryProvenance;
  }): Promise<void>;
  enqueueDeliveries(
    inputs: readonly {
      destination: Destination;
      text: string;
      idempotencyKey: string;
      provenance?: DeliveryProvenance;
    }[],
  ): Promise<void>;
  createContextRequest(source: string, query: SurfaceContextQuery): Promise<SurfaceContextRequest>;
  getContextRequest(id: string): Promise<SurfaceContextRequest | null>;
  deleteContextRequest(id: string): Promise<void>;
  pendingContextRequests(source: string): Promise<SurfaceContextRequest[]>;
  fulfillContextRequest(id: string, outcome: { result?: SurfaceContextResult; error?: string }): Promise<boolean>;
  onContextRequestCreated(listener: (request: SurfaceContextRequest) => void): () => void;
  surfaceMirrored(kind: string): boolean;
  chatSurfaces(): { kind: string; label: string; mark?: string; url?: string }[];
  holdSurfaceRoom(container: string, source: SurfaceSource, left?: string): Promise<void>;
  ingestSurfaceEvents(
    events: IngestEvent[],
    surface?: string,
    self?: { name?: string; mentionId?: string },
    beforeCommit?: BeforeCommit,
  ): Promise<{ upserted: number }>;
  searchSurface(query: string, opts?: SearchOpts): Promise<CachedMessage[]>;
  readSurfaceMessages(container: string, opts?: ReadMessagesOpts): Promise<CachedMessage[]>;
  activeSurfaceThreads(opts?: { container?: string; limit?: number }): Promise<ActiveThread[]>;
  listSurfaceContainers(opts?: { limit?: number }): Promise<ContainerSummary[]>;
  getChannelPolicy(container: string): Promise<ChannelPolicy | null>;
  setChannelPolicy(
    container: string,
    orders: string,
    setBy?: string,
    bots?: Record<string, TriggerBot>,
    sessionId?: string,
    ambientEnabled?: boolean | null,
  ): Promise<ChannelPolicy | null>;
  judgeAmbientContainer(
    surface: string,
    container: string,
    opts?: { reason?: "messages" | "scheduled" },
  ): Promise<AmbientDecision>;
  ackDelivery(id: string, slackApiMs?: number, messageTs?: string): Promise<void>;
  failDelivery(id: string, reason: string): Promise<Delivery | null>;
  ackDeliveryByKey(idempotencyKey: string): Promise<void>;
  setRunDeliveryState(runId: string, state: RunDeliveryState): Promise<boolean>;
  upsertDirectory(tenant: Tenant, members: DirectoryMember[], syncedAt?: number): Promise<boolean>;
  upsertChannels(
    tenant: Tenant,
    channels: DirectoryChannel[],
    channelMembers?: ChannelMembership[],
    syncedAt?: number,
    channelRosterIds?: string[],
    revocations?: ChannelMembership[],
    partial?: boolean,
  ): Promise<boolean>;
  upsertGroups(
    tenant: Tenant,
    groupMembers: GroupMembership[],
    syncedAt?: number,
    groupIds?: string[],
    groupRosterIds?: string[],
    groupObservedIds?: string[],
  ): Promise<boolean>;
  registerGroupRoster(
    tenant: Tenant,
    groupId: string,
    principalIds: readonly string[] | undefined,
    observedAt: number,
  ): Promise<boolean>;
  setDirectoryWorkspace(tenant: Tenant, meta: DirectoryMeta): Promise<void>;
  directoryMeta(): Promise<DirectoryMeta>;
  resolveRecipient(query: string): Promise<RecipientResolution>;
  resolveChannel(query: string): Promise<ChannelResolution>;
  directoryMember(principalId: string): Promise<DirectoryMember | null>;
  directoryMembersFor(principalIds: readonly string[]): Promise<Map<string, DirectoryMember>>;
  samePerson(a: string, b: string): Promise<boolean>;
  personMatcher(actorId: string): Promise<(id: string) => Promise<boolean>>;
  cronAdminUrl(cron: Cron): string | undefined;
  channelName(channelId: string): Promise<string | undefined>;
  ambientJudge?(systemPrompt: string, prompt: string): Promise<string | undefined>;
  summarizeCronEdit?(change: string, signal?: AbortSignal): Promise<string | undefined>;
  directoryMembers(): Promise<DirectoryMember[]>;
  directoryChannels(): Promise<DirectoryChannel[]>;
  directoryChannelsFor(principalId: string, channelIds?: readonly string[]): Promise<DirectoryChannel[]>;
  channelMember(channelId: string, principalId: string): Promise<boolean>;
  channelMemberships(
    channelIds: readonly string[],
    principalId: string,
  ): Promise<Map<string, import("../directory/directory-store.ts").ChannelMembershipFacts>>;
  channelRosters(tenant: Tenant, channelIds: readonly string[]): Promise<Map<string, string[]>>;
  recordPrincipalDelivery(deliveryId: string, recipientThreadRef: string): Promise<void>;
  reachNow(input: ReachNowInput): Promise<ReachNowResult>;
  resolveReachTarget(target: ReachTarget, authorityId: string, openGroupFor?: Tenant): Promise<ReachResolution>;
  deploy(input: DeployInput): Promise<PublishedApp>;
  redeploy(id: string, input: RedeployInput): Promise<PublishedApp>;
  listApps(): Promise<PublishedApp[]>;
  getApp(idOrName: string): Promise<PublishedApp | null>;
  listAppsForViewer(tenant: Tenant, viewer: AppGitCaller, git?: AppGitUrlOptions): Promise<ViewerApp[]>;
  effectiveAppPermission(d: PublishedApp, principalId: string): Promise<Permission | null>;
  appGitPermissionFor(
    idOrName: string,
    viewer: Pick<CapabilityClaims, "actorId" | "botActor" | "ephemeral">,
  ): Promise<"read" | "write" | null>;
  appGitPermissionsFor(
    tenant: Tenant,
    publishedApps: readonly PublishedApp[],
    viewer: Pick<CapabilityClaims, "actorId" | "botActor" | "ephemeral">,
  ): Promise<Array<"read" | "write" | null>>;
  listSkills(): Promise<Skill[]>;
  getSkill(id: string): Promise<Skill | null>;
  archiveSkill(id: string): Promise<Skill>;
  listVisibleSkills(
    principalId: string,
    ownScopeBotWork: boolean,
    onlyScope?: ScopeId | null,
  ): Promise<SkillResolution[]>;
  canManageSkill(skill: Skill, principalId: string, botWork: boolean): Promise<boolean>;
  manageableSkills(
    tenant: Tenant,
    skills: readonly Skill[],
    principalId: string,
    botWork: boolean,
  ): Promise<Set<string>>;
  updateOwnedSkill(
    id: string,
    principalId: string,
    patch: { description?: string; body?: string },
    opts?: SkillEditor,
  ): Promise<Skill | "authority_required" | null>;
  restoreOwnedSkill(
    id: string,
    principalId: string,
    opts?: SkillEditor,
  ): Promise<Skill | "exists" | "authority_required" | null>;
  listSkillPacks(): Promise<SkillPack[]>;
  getSkillPack(id: string): Promise<SkillPack | null>;
  registerSkillPack(input: NewSkillPack): Promise<SkillPack>;
  updateSkillPack(id: string, patch: Partial<Omit<SkillPack, "id" | "createdAt">>): Promise<SkillPack>;
  skillPackCatalog(id: string): Promise<IngestPlan & { bundlePaths: string[] }>;
  importSkillPack(id: string, selected: "all" | string[], scopeIds?: ScopeId[]): Promise<ImportResult>;
  syncSkillPack(id: string): Promise<ImportResult>;
  removeSkillPack(id: string): Promise<{ removed: number }>;
  createOwnedSkill(input: {
    principalId: string;
    homeScope?: ScopeId;
    name: string;
    description: string;
    body: string;
    requiredCapabilities?: string[];
  }): Promise<Skill | null>;
  deleteOwnedSkill(
    input: SkillEditor & { principalId: string; id: string },
  ): Promise<"missing" | "forbidden" | "authority_required" | "deleted">;
  rollbackApp(id: string, version: number, actor?: string): Promise<void>;
  archiveApp(id: string): Promise<void>;
  restoreApp(id: string, actorId?: string): Promise<PublishedApp>;
  canManageApp(
    idOrName: string,
    caller: Pick<CapabilityClaims, "actorId" | "botActor">,
    actingScopeId?: ScopeId,
  ): Promise<boolean>;
  renameApp(id: string, name: string): Promise<PublishedApp>;
  setAppDisplayName(id: string, displayName: string): Promise<PublishedApp>;
  setAppIcon(id: string, icon: Icon | null, actorId?: string): Promise<PublishedApp>;
  setAppAlwaysOn(id: string, alwaysOn: boolean): Promise<PublishedApp>;
  setAppEmbedAncestors(id: string, embedAncestors: string[]): Promise<PublishedApp>;
  setAppThumbnail(id: string, thumbnail: string, actor: string): Promise<PublishedApp>;
  appThumbnail(id: string): Promise<string | null>;
  canSetAppPublic(idOrName: string, actor: AppActor): Promise<boolean>;
  setAppPublic(idOrName: string, isPublic: boolean, actor: SigningAppActor): Promise<PublishedApp>;
  setAppConnectors(idOrName: string, connectors: string[], actor: SigningAppActor): Promise<PublishedApp>;
  ensureSeededApp(
    person: string,
    seed: string,
    opts: { reset?: boolean; signOff: SigningAppActor["signOff"] },
  ): Promise<SeededApp>;
  maintainApps(): Promise<number>;
  publishDueLiveEdits(): Promise<number>;
  appLiveEdit(id: string): Promise<{ draft: AppDraft | null } | null>;
  reachApp(id: string, principalId: string, opts?: ReachOptions): Promise<Reach>;
  appLogsFor(
    id: string,
    principalId: string,
    opts: { tailLines: number },
  ): Promise<{ status: "ok"; logs: string | null } | { status: "not_found" | "denied" }>;
  shareApp(
    idOrName: string,
    grantee: ScopeId,
    permission: Permission | null,
    actor: AppActor,
    opts?: { notify?: boolean },
  ): Promise<AppGrantee[]>;
  inviteToApp(
    idOrName: string,
    email: string,
    actor: AppActor,
    opts?: { notify?: boolean },
  ): Promise<{
    grantees: AppGrantee[];
    invitation: AppInvitation;
  }>;
  appGrantees(idOrName: string): Promise<AppGrantee[]>;
  appUrl(publishedApp: PublishedApp): string | undefined;
  appGitRepoPath(id: string): Promise<string | null>;
  runAppGitPush<T>(
    id: string,
    actor: string | undefined,
    runReceivePack: () => Promise<{ result: T; ok: boolean }>,
    scope?: Pick<AppGitAccessScope, "scopeId" | "scopeVersion">,
  ): Promise<T | null>;
  appGitUrlFor(idOrName: string, caller: AppGitCaller, opts: AppGitUrlOptions): Promise<AppGitUrl | null>;
  authorizesAppGitAccess(
    id: string,
    principalId: string,
    permission: "read" | "write",
    scope?: AppGitAccessScope,
  ): Promise<boolean>;
  reapIdleApps(ttlMs: number, now?: number): Promise<number>;
  listEnvironments(): Promise<{ environment: Environment; attachments: EnvironmentAttachment[] }[]>;
  createEnvironment(input: { scopeId: ScopeId; name: string; actorId: string }): Promise<Environment>;
  resolveEnvironmentByName(name: string): Promise<Environment | null>;
  attachScope(input: { scopeId: ScopeId; environmentId: string; actorId: string }): Promise<void>;
}

interface AppGitPrincipals {
  authorizes(
    publishedApp: PublishedApp,
    principalId: string,
    permission: "read" | "write",
  ): Promise<boolean | undefined>;
}

export interface AppDeps {
  linkedWebContinuation?: { issuer: string };
  autoPilotReviews?: ReviewStore;
  mergeQuestions?: MergeQuestionStore;
  autoPilotAsk?: AskReviewer;
  isOrgAdmin?: (principalId: string) => Promise<boolean>;
  personas?: PersonaService;
  personaHandover?: PersonaHandover;
  externalSlackPolicies?: ExternalSlackPolicies;
  admittedWork?: AdmittedWork;
  shutdown?: () => AbortSignal;
  resourceSearch: ResourceSearchStore;
  swarms?: SwarmService;
  identity: IdentityService;
  users: UserStore;
  publicWebUrl?: string;
  chatWebUrl?: string;
  inviteMailer: Mailer | undefined;
  sessions: SessionStore;
  orchestrator: Orchestrator;
  runs: RunStore;
  maxAttempts: number;
  runWaitMs?: number;
  turnStream?: TurnStream;
  runStreamEvents?: EventBus<RunStreamEvent>;
  runActivity?: RunActivityStore;
  signals: RunSignalStore;
  settleTreeWakes?: (root: Session, botRunsOnly?: boolean) => Promise<void>;
  modelCredentials: ModelCredentialStore;
  userModelCredentials: UserModelCredentialStore;
  mcpServers: McpServerStore;
  mcpToolService: McpToolService;
  modelCredentialFetch?: typeof fetch;
  modelRegistry: ModelOverlayStore;
  refreshModels: () => Promise<void>;
  customProviders: CustomProviderStore;
  refreshCustomProviders: () => Promise<void>;
  acl: AclStore;
  admin: AdminService;
  skills: SkillStore;
  skillPacks?: SkillPackStore;
  skillFetcher: SkillPackFetcher;
  skillBundles: SkillBundleStore;
  advisoryLock: AdvisoryLock;
  auditLog: AuditLog;
  config: ScopedConfigStore;
  crons: CronStore;
  webhooks: WebhookStore;
  deliveries: DeliveryStore;
  directory: DirectoryStore;
  teams?: TeamStore;
  emailAuthMembers?: DirectoryMember[];
  managedGroups: ManagedGroups;
  sharedChats: SharedChats;
  deploy: DeployService;
  deployAppsDomain?: string;
  appGitPrincipals?: AppGitPrincipals;
  deploymentLayer: DeploymentLayerRuntime;
  files: FileArtifactStore;
  approvals: DurableMap<PendingApprovalRecord>;
  approvalGrants: DurableMap<CommandApprovalGrant>;
  continueApproval?: import("../triggers/approval-continuation.ts").ApprovalContinuation;
  sessionStateBus: SessionStateBus;
  ledgerEventBus: LedgerEventBus;
  contextRequests: DurableMap<SurfaceContextRequest>;
  environments: EnvironmentStore;
  processes?: ProcessRegistry;
  monitors: MonitorStore;
  sandbox: Sandbox;
  reaperPoke?: () => void;
  engaged?: EngagedRegistry;
  surfaceCache: SurfaceCache;
  surfaces: SurfaceRegistry;
  channelPolicy: ChannelPolicyStore;
  ambientJudge?: (systemPrompt: string, prompt: string, signal?: AbortSignal) => Promise<string | undefined>;
  summarizeCronEdit?: (change: string, signal?: AbortSignal) => Promise<string | undefined>;
  ambientJudgments?: AmbientJudgmentStore;
  errors: ErrorLog;
  ackEmojiPicks?: AckEmojiPickStore;
  judgeModelId?: () => string;
  providerKeys?: ModelProviderAvailability;
  runtimeFallback: RuntimeChoice;
}

export interface ContextSummary {
  scopeId: ScopeId;
  kind: "personal" | "channel" | "group";
  name: string | null;
  isPrivate?: boolean;
  sessionCount: number;
  lastActivityAt: number | null;
  groupMembers?: Array<{ principalId: string; displayName: string; avatarUrl?: string }>;
}

interface FileListItem {
  id: string;
  ownerScopeId: ScopeId;
  name: string;
  mimetype: string;
  sizeBytes: number;
  direction: "in" | "out";
  createdAt: number;
  createdInScope?: ScopeId;
  openable: boolean;
  etag?: string;
}

type FileEditRefusal =
  | "unauthorized"
  | "not_found"
  | "forbidden"
  | "unsupported_media_type"
  | "precondition_required"
  | "invalid_if_match"
  | "weak_validator"
  | "precondition_failed"
  | "stale"
  | "edit_expired";

export interface FileListPage {
  owned: FileListItem[];
  shared: FileListItem[];
  nextCursor?: string;
}

interface OpenedFile {
  name: string;
  mimetype: string;
  etag: string;
  editable?: boolean;
  sizeBytes: number;
  stream: Readable;
  range?: ByteRange;
}

export interface ScopeApp {
  id: string;
  name: string;
  status: PublishedApp["status"];
  permission: Permission;
  currentVersion: number;
}

interface ScopeSkill {
  id: string;
  name: string;
  description: string;
  status: Skill["status"];
}

interface ScopeResources {
  files: FileListItem[];
  webhooks: Webhook[];
  crons: Cron[];
  apps: ScopeApp[];
  skills: ScopeSkill[];
  manageable: boolean;
}

export function toFileItem(a: FileArtifact, opts?: { withEtag?: boolean }): FileListItem {
  return {
    id: a.id,
    ownerScopeId: a.ownerScopeId,
    name: a.name,
    mimetype: a.mimetype,
    sizeBytes: a.sizeBytes,
    direction: a.direction,
    createdAt: a.createdAt,
    ...(a.createdInScope ? { createdInScope: a.createdInScope } : {}),
    openable: a.blobKey != null,
    ...(opts?.withEtag && a.blobKey ? { etag: fileEtag(a) } : {}),
  };
}

export class SoulUpdateDeniedError extends Error {
  constructor() {
    super("not authorized to update SOUL for this scope");
    this.name = "SoulUpdateDeniedError";
  }
}

export class SideChatAnchorError extends Error {
  constructor() {
    super("sideChat needs a nonempty quote and an entrySeq inside the forked range");
    this.name = "SideChatAnchorError";
  }
}

export class SoulVersionConflictError extends Error {
  constructor() {
    super("Guidance changed; read it and retry the edit.");
    this.name = "SoulVersionConflictError";
  }
}

export const CONTEXT_REQUEST_EXPIRY_MS = 2 * 60_000;

export const STALE_LEASE_GRACE_MS = 30_000;

interface SessionPageQuery {
  limit: number;
  before?: { activity: number; id: string };
  status?: SessionPageStatus;
  meeting?: boolean;
  surface?: string;
  scopeId?: ScopeId;
  titleQuery?: string;
  bot?: string;
}

export type SessionPageStatus = "active" | "archived" | "waiting";

interface SessionPageResult {
  sessions: Session[];
  pinned?: Session[];
  next: { activity: number; id: string } | null;
  hasArchived?: boolean;
}
