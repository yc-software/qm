import type { ModelBilling } from "./model/model-route.ts";
import type { MessageSource, SurfaceClient } from "../plugins/chassis/src/client-surface.ts";
import type { ResolvedSecurityPolicy } from "./security/security-posture.ts";
import type { SharingPosture } from "./resolution/sharing-posture.ts";
import type { SurfaceAccount, TurnSurfaceOrigin } from "./surfaces/contract.ts";
import type { SessionOrigin } from "./sessions/session-store.ts";
import type { Icon } from "./util/icon.ts";
import { knownUserId, personUserId, userPerson } from "./directory/person-refs.ts";

export type PrincipalType = "internal" | "guest";

export const PRINCIPAL_TYPES = ["internal", "guest"] as const satisfies readonly PrincipalType[];

export function isPrincipalType(value: unknown): value is PrincipalType {
  return typeof value === "string" && (PRINCIPAL_TYPES as readonly string[]).includes(value);
}

export interface Principal {
  id: string;
  type: PrincipalType;
  teamIds?: string[];
  displayName?: string;
  outsiderKey?: string;
}

export const SCOPE_KINDS = ["personal", "channel", "team", "org", "group", "persona"] as const;
export type ScopeKind = (typeof SCOPE_KINDS)[number];

export type ScopeId = string;

function isScopeKind(s: string): s is ScopeKind {
  return (SCOPE_KINDS as readonly string[]).includes(s);
}

export function scopeId(kind: ScopeKind, ref: string): ScopeId {
  return `${kind}:${kind === "personal" ? personUserId(ref) : ref}`;
}

export interface WornPersona {
  id: string;
  name: string;
  icon?: Icon;
  app?: string;
}

export function wornPersona(persona: WornPersona, app?: string): WornPersona {
  return {
    id: persona.id,
    name: persona.name,
    ...(persona.icon ? { icon: persona.icon } : {}),
    ...(app ? { app } : {}),
  };
}

export function appAccount(persona: WornPersona | undefined): SurfaceAccount | undefined {
  return persona?.app ? { id: persona.app } : undefined;
}

export function viaApp<D extends Destination>(destination: D, account: SurfaceAccount | undefined): D {
  return destination.account || !account ? destination : { ...destination, account };
}

export function wornOn<D extends Destination>(destination: D, persona: WornPersona, account?: SurfaceAccount): D {
  return { ...viaApp(destination, account ?? appAccount(persona)), persona };
}

export const SLACK_DELIVERY_TYPES = ["slack", "group", "principal"];

export function slackAppOf(destination: Pick<Destination, "type" | "account">): SurfaceAccount | undefined {
  return SLACK_DELIVERY_TYPES.includes(destination.type) ? destination.account : undefined;
}

export function personaSlackAccount(personaId: string): string {
  return `persona:${personaId}`;
}

export function personalScope(principalId: string): ScopeId {
  return scopeId("personal", principalId);
}

export function scopeActor(scope: ScopeId): string {
  return `system:${scope}`;
}

export function actsAsScope(principalId: string, scope: ScopeId): boolean {
  return principalId === scopeActor(scope);
}

export function isSystemActor(actorId: string | undefined): boolean {
  return !!actorId?.startsWith("system:");
}

export function actingScope(principalId: string): ScopeId | undefined {
  return isSystemActor(principalId) ? (principalId.slice(scopeActor("" as ScopeId).length) as ScopeId) : undefined;
}

export function parseScopeId(id: ScopeId): { kind: ScopeKind | null; ref: string } {
  const sep = id.indexOf(":");
  if (sep < 0) return { kind: null, ref: "" };
  const raw = id.slice(0, sep);
  const ref = id.slice(sep + 1);
  if (raw === "personal") return { kind: raw, ref: userPerson(ref) };
  return { kind: isScopeKind(raw) ? raw : null, ref };
}

export function scopeOwnerFilter(scope: ScopeId): { owner?: ScopeId; includes: (ownerScopeId?: ScopeId) => boolean } {
  const owner = parseScopeId(scope).kind === "org" ? undefined : scope;
  return { owner, includes: (ownerScopeId) => owner === undefined || ownerScopeId === owner };
}

export function canonicalScopeId(id: ScopeId): ScopeId {
  const { kind, ref } = parseScopeId(id);
  return kind === "personal" ? scopeId(kind, ref) : id;
}

export function knownScopeId(id: ScopeId): ScopeId {
  const { kind, ref } = parseScopeId(id);
  if (kind !== "personal") return id;
  const known = knownUserId(ref);
  return known ? `personal:${known}` : id;
}

export function scopeLabel(id: ScopeId): string {
  const { kind, ref } = parseScopeId(id);
  return kind === "personal" ? `${kind}:${ref}` : id;
}

export function isManageableCreationScope(id: ScopeId | undefined): boolean {
  if (!id) return false;
  const { kind } = parseScopeId(id);
  return kind === "channel" || kind === "team";
}

export function isSharedScope(id: ScopeId | undefined): boolean {
  if (!id) return false;
  const { kind } = parseScopeId(id);
  return kind === "channel" || kind === "group";
}

export function isRecallRoom(id: ScopeId): boolean {
  return isSharedScope(id) || parseScopeId(id).kind === "persona";
}

export type ConversationKind = "dm" | "channel" | "group";

export interface Conversation {
  teamIds?: string[];
  kind: ConversationKind;
  threadRef: string;
  channelRef?: string;
  channelName?: string;
  audience: Principal[];
  isPrivate?: boolean;
  isMpim?: boolean;
  publishMembers?: Principal[];
}

export type SessionType = "dm" | "channel" | "group";

export interface SurfaceBriefing {
  name: string;
  state?: string;
  instructions?: string;
}

export type ChildIsolationMode = "shared" | "worktree" | "sandbox";

export interface ChildWorkdir {
  workdir: string;
  branch: string;
  base?: string;
}

export interface ChildIsolation {
  mode: ChildIsolationMode;
  sandboxId?: string;
  workdir?: string;
  branch?: string;
  base?: string;
  baseChain?: ChildWorkdir[];
}

export interface SpawnMeta extends Pick<
  TurnRequestFields,
  | "surfaceOrigin"
  | "personaId"
  | "surfaceTools"
  | "liveReplies"
  | "gatewayContext"
  | "deliveryCandidates"
  | "origin"
  | "scopeVersion"
  | "deliveryTarget"
  | "timezone"
  | "readOnly"
  | "memoryNotebookOnly"
  | "botActor"
  | "model"
  | "thinkingLevel"
  | "fastMode"
  | "reportTo"
> {
  personaVia?: string[];
  openFingerprint?: string;
  sessionParticipantIds?: readonly string[];
  surface: string;
  conversation: Conversation;
  actor: Principal;
  isolation?: ChildIsolation;
  persistent?: boolean;
  retired?: boolean;
}

export interface Session {
  id: string;
  type: SessionType;
  scopeId: ScopeId;
  threadRef: string;
  surface?: string;
  firstUserSource?: MessageSource;
  createdAt: number;
  channelName?: string;
  title?: string | null;
  archived?: boolean;
  ephemeral?: true;
  fireAndForget?: true;
  pinned?: boolean;
  color?: string;
  unread?: boolean;
  mentions?: number;
  forkedFrom?: { sessionId: string; title?: string | null };
  forkBoundarySeq?: number;
  sideChat?: { entrySeq: number; quote: string; occurrence: number; expanded: boolean };
  parentSessionId?: string;
  origin?: SessionOrigin;
  spawnMeta?: SpawnMeta;
  botWork?: true;
  surfaceBinding?: TurnSurfaceOrigin;
  runtime?: TurnRuntime;
  personaId?: string;
  meetingId?: string;
  replyPreview?: string;
  lastActivityAt?: number;
  hasEntries?: boolean;
  working?: boolean;
  awaitingInput?: boolean;
  approvals?: { pending: number; latestAt: number };
  lastTurnFailed?: boolean;
  canContinue?: boolean;
  backgroundJobs?: number;
  watches?: number;
  crons?: number;
  goal?: { objective: string; activeMs: number; runningSince?: number; floor?: Record<string, number> };
  subagents?: { running: number; waiting: number };
  workingSince?: number;
  workingRun?: string;
  purpose?: string;
}

export interface Resolution {
  writableScopeId: ScopeId;
  readOnlyScopeIds: ScopeId[];
  personaScopeId?: ScopeId;
  systemPrompt: string;
  egress: EgressPolicy;
  commandPolicy: CommandPolicy;
  securityPolicy: ResolvedSecurityPolicy;
  sharingPosture?: SharingPosture;
  approvalGrantModes: ApprovalGrantModes;
  orgScopeId: ScopeId;
  grantedHandles: GrantedHandle[];
  guidance?: string;
  soulScopeId?: ScopeId;
}

export type Permission = "read" | "write";

export interface Grant {
  ownerScopeId: ScopeId;
  ref: string;
  granteeScopeId: ScopeId;
  permission: Permission;
  grantedBy: string;
}

export type GrantedHandleSource = "acl_grant" | "open_posture" | "persona";

export interface GrantedHandle {
  source: GrantedHandleSource;
  handlePath: string;
  ownerScopeId: ScopeId;
  fileId: string;
  permission: Permission;
}

export interface Destination {
  account?: SurfaceAccount;
  keychainAskId?: string;
  deploymentAccess?: { deploymentId: string; requesterId: string };
  commandApprovalId?: string;
  webHome?: true;
  type: string;
  target: string;
  audienceScopeId?: ScopeId;
  onBehalfOf?: string;
  relaySender?: string;
  persona?: WornPersona;
  threadTs?: string;
  editRef?: string;
  outboxOnly?: true;
  unfurlLinks?: boolean;
  react?: { messageTs: string; emoji: string };
  delete?: { messageTs: string };
  edit?: { messageTs: string };
  pin?: { messageTs: string; remove?: boolean };
  identity?: string;
  debugFooter?: string;
  editNote?: string;
  webTranscript?:
    | { kind: "reply" }
    | { kind: "slack_reply"; sessionId: string; ts: string; name: string; speakerId: string }
    | { kind: "turn_failure"; notBefore: number; runId?: string };
}

export interface CandidateDestination extends Destination {
  key: string;
  label: string;
}

export function candidateDestination(c: CandidateDestination): Destination {
  return {
    type: c.type,
    target: c.target,
    ...(c.account ? { account: c.account } : {}),
    ...(c.audienceScopeId ? { audienceScopeId: c.audienceScopeId } : {}),
  };
}

export type BackgroundWakeTrigger = "cron" | "webhook" | "monitor" | (string & {});

export interface DeliveryProvenance {
  sourceTitle?: string;
  sourceId?: string;
  trigger: BackgroundWakeTrigger;
  surface: string;
  fireKey: string;
  sourceScopeId: ScopeId;
  sourceThreadRef: string;
  sourceSessionId?: string;
  sourceRunId?: string;
  sourceUserSeq?: number;
  sourceAssistantEntrySeq?: number;
}

export interface Delivery {
  id: string;
  destination: Destination;
  text: string;
  attachments?: OutgoingAttachment[];
  provenance?: DeliveryProvenance;
  idempotencyKey: string;
  createdAt: number;
  deliveredAt: number | null;
  expiredAt?: number;
  failedReason?: string;
  shadow?: boolean;
  recipientThreadRef?: string;
  deliverLatencyMs?: number;
  slackApiMs?: number;
  messageTs?: string;
}

export interface EgressPolicy {
  allowedHosts: string[];
  denyAll?: boolean;
  denyPrivateNetworks?: boolean;
  privateNetworkAllowedHosts?: string[];
  deniedHosts?: string[];
}

export type CommandDecision = "allow" | "deny" | "require_approval";

export interface CommandRule {
  pattern: string;
  decision: CommandDecision;
  reason?: string;
}

type CommandPolicyMode = "denylist" | "allowlist";

export interface CommandPolicy {
  mode: CommandPolicyMode;
  rules: CommandRule[];
}

interface BlobAttachment {
  name: string;
  mimetype: string;
  sizeBytes: number;
  blobId: string;
}

export type IncomingAttachment = BlobAttachment & {
  sourceId?: string;
  author?: string;
};

export type OutgoingAttachment = BlobAttachment & {
  artifactId?: string;
  artifactViewerId?: string;
};

export interface AttachmentMeta {
  name: string;
  mimetype: string;
  sizeBytes: number;
  direction: "in" | "out";
  author?: string;
  artifactId?: string;
  sourceId?: string;
}

export interface GatewayContext {
  location?: string;
  details?: Record<string, string>;
  hostIds?: Record<string, string>;
  instructions?: string;
  reactionGuidance?: string;
  botHandle?: string;
}

export interface ConversationTurn {
  role: "user" | "bot" | "assistant";
  name?: string;
  text: string;
}

export interface OverheardMessage {
  ts: string;
  role: "user" | "bot" | "self";
  name?: string;
  speakerId?: string;
  text: string;
  files?: string[];
  mentions?: Record<string, string>;
}

export interface WatchBinding {
  id: string;
  sourceHash: string;
}

export type TurnOrigin =
  | { kind: "human"; id?: string; messageTs?: string; entryTs?: string; viaToken?: true }
  | { kind: "ambient"; id?: string; entryTs?: string; live?: boolean }
  | {
      kind: "automation";
      requireCronApprovals?: true;
      mixedAmbientBatch?: true;
      webhookOrigin?: true;
      requiredGrantId?: string;
      watch?: WatchBinding;
      screenData?: string;
      destination?: Destination;
      fire?: true;
    }
  | { kind: "direct"; id?: string };

export interface ClientToolDeclaration {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  timeoutMs?: number;
  needsApproval?: (params: unknown) => boolean;
  approvalReason?: string;
  approvalGrant?: (params: unknown, context?: ApprovalGrantContext) => ApprovalGrantUnit | Promise<ApprovalGrantUnit>;
}

export interface ClientToolResult {
  images?: Array<{ data: string; mimeType: "image/png" | "image/jpeg" }>;
  content: string;
  structured?: unknown;
  isError?: boolean;
}

export type TurnRequest = TurnRequestFields & { surface: string } & SurfaceClient;

export interface TurnRequestFields {
  linkedWebContinuation?: true | { sourceRunId: string };
  desktopClientId?: string;
  typedOn?: { desktopApp: true; window: string; installationId?: string } | { desktopApp: false };
  desktopName?: string;
  midTurn?: "steer" | "queue";
  surfaceOrigin?: TurnSurfaceOrigin;
  sessionSenderId?: string;
  reportTo?: string;
  delegatingRunId?: string;
  continuesRunId?: string;
  privateSessionMessage?: true;
  sessionMessageDepth?: number;
  scopeVersion?: string;
  deliveryTarget?: string;
  deliveryCandidates?: { target: string; label: string }[];
  actor: ActorAssertion;
  conversation: Omit<Conversation, "teamIds" | "audience" | "publishMembers"> & {
    audience?: ActorAssertion[];
    publishMembers?: ActorAssertion[];
  };
  text: string;
  origin?: TurnOrigin;
  gatewayContext?: GatewayContext;
  cronScript?: import("./triggers/types.ts").CronScript;
  cronScriptTrial?: boolean;
  infrequentCron?: boolean;
  modelAccount?: import("./resolution/config-store.ts").ModelAccount;
  personaId?: string;
  botActor?: boolean;
  conversationHeader?: string;
  priorTurns?: ConversationTurn[];
  overheard?: OverheardMessage[];
  detectContext?: string;
  detectOpener?: string;
  attachments?: IncomingAttachment[];
  inboundNotes?: string[];
  model?: string;
  thinkingLevel?: string;
  fastMode?: boolean;
  readOnly?: boolean;
  ephemeral?: boolean;
  fireAndForget?: boolean;
  skipMemory?: boolean;
  replyOptional?: boolean;
  memoryNotebookOnly?: boolean;
  surfaceTools?: boolean;
  addressed?: boolean;
  liveReplies?: boolean;
  envelopeWrapped?: boolean;
  displayText?: string;
  turnWallClockMs?: number;
  timezone?: string;
  approval?: { requestId: string; approved: boolean; scope?: ApprovalScope; also?: string[] };
  declinePendingApprovals?: boolean;
  proactiveOpener?: boolean;
  spawned?: boolean;
  idempotencyKey?: string;
  redeliveryKey?: string;
  async?: boolean;
  clientTools?: ClientToolDeclaration[];
  surfaceBriefing?: SurfaceBriefing;
}

export interface ActorAssertion {
  externalId: string;
  isExternalGuest?: boolean;
  isBot?: boolean;
  teamIds?: string[];
  displayName?: string;
  outsiderKey?: string;
}

interface StrictToolGrant {
  tool: string;
  proposedInput?: Record<string, unknown>;
}

export type CompleteApprovalText = "command" | "signoff";

export type IncompleteInput =
  | "sensitive_key"
  | "secret_pattern"
  | "rescreen"
  | "repeated_secret"
  | "serialization"
  | "destination"
  | "verification"
  | "omitted";

interface ApprovalDisclosure {
  completeText?: CompleteApprovalText;
  incompleteInput?: IncompleteInput;
  strictToolGrant?: StrictToolGrant;
}

export interface ToolApproval extends ApprovalDisclosure {
  command: string;
  reason: string;
  kind?: "approval";
  matched?: string;
  purpose?: string;
  approvalKey?: string;
  summary?: string;
  grantModes?: ApprovalGrantModes;
  call?: ApprovedToolCallSpec;
  grant?: ApprovalGrantOffer;
}

export interface PendingApproval extends ApprovalDisclosure {
  requestId: string;
  sessionId?: string;
  command: string;
  reason: string;
  matched?: string;
  purpose?: string;
  summary?: string;
  summaryDetail?: string;
  approvalKey?: string;
  grantModes?: ApprovalGrantModes;
  blocksInput?: boolean;
  kind?: "approval" | "input";
  executesOnApprove?: boolean;
  webhookOrigin?: true;
  call?: ApprovedToolCallSpec & { complete?: true };
  grantCovers?: string;
  grantCaution?: string;
  subagent?: string;
}

export interface ApprovedToolCallSpec {
  tool: string;
  input: Record<string, unknown>;
}

export const APPROVAL_LIFETIME_MS = 60 * 60_000;

export interface PendingApprovalRecord extends ApprovalDisclosure {
  cardBatch?: { leader: string; members?: string[] };
  screenedOutput?: { tool: string; text: string; sourceScopeId?: ScopeId };
  sessionId: string;
  command: string;
  createdAt?: number;
  reason?: string;
  matched?: string;
  purpose?: string;
  summary?: string;
  summaryDetail?: string;
  approvalKey?: string;
  grantModes?: ApprovalGrantModes;
  request?: TurnRequest;
  personAuthority?: boolean;
  chatReplyRunId?: string;
  people?: string[];
  classifiedAttachments?: string[];
  allowedInputBy?: string;
  blocksInput?: boolean;
  kind?: "approval" | "input";
  call?: ApprovedToolCallSpec;
  grant?: ApprovalGrantOffer;
  cardTo?: string;
}

type ApprovalScope = "once" | "session" | "always";

export interface ApprovalGrantContext {
  desktopInstallation?: (machine?: string) => Promise<DesktopInstallation | undefined>;
}

export interface DesktopInstallation {
  id: string;
  name?: string;
  implied?: true;
}

export interface ApprovalGrantUnit {
  unit: string;
  covers?: string;
  caution?: string;
  widest: Exclude<ApprovalScope, "once">;
  params?: Record<string, unknown>;
}

export interface ApprovalGrantOffer {
  key: string;
  covers: string;
  caution?: string;
}

export interface ApprovalGrantModes {
  session: boolean;
  always: boolean;
}

export interface CommandApprovalGrant {
  actorId: string;
  command: string;
  scope: Exclude<ApprovalScope, "once">;
  createdAt: number;
  sessionId?: string;
  approvalKey: string;
}

export interface TurnRuntime {
  modelId: string;
  label?: string;
  change?: { rule: string } | { agent: "task" | "scope" };
  settingModelId?: string;
  source?: string;
  billing?: ModelBilling;
}

export type StopScope = "run" | "session" | "tree" | "ancestor";

export interface TurnResult {
  status: "ok" | "refused" | "failed" | "pending_approval" | "queued" | "silent" | "react";
  sessionId?: string;
  reply?: string;
  reactions?: string[];
  reason?: string;
  refusalKind?:
    | "security_quarantine"
    | "model_budget"
    | "approval_denied"
    | "approval_expired"
    | "internal_only"
    | "linked_bot"
    | "persona_access"
    | "project_version_changed";
  setupCard?: "model_connect";
  errorCode?: string;
  adminUrl?: string;
  runId?: string;
  steered?: true;
  steerTs?: string;
  stopped?: boolean;
  stopScope?: StopScope;
  pendingApprovals?: PendingApproval[];
  attachments?: OutgoingAttachment[];
  sourceUserSeq?: number;
  sourceAssistantEntrySeq?: number;
  runtime?: TurnRuntime;
  scriptVerdict?: string;
  retracted?: string[];
  persona?: WornPersona;
}
