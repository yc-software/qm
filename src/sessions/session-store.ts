import { createHash } from "node:crypto";
import type { MessageSource } from "../../plugins/chassis/src/client-surface.ts";
import type { TenantLookup } from "../tenants/lookup.ts";
import type { Tenant } from "../tenants/context.ts";
import type { PoolClient } from "../persistence/pg-pool.ts";
import type { ScopeId, Session, SessionType, SpawnMeta } from "../types.ts";
import type { GoalRecord } from "../agent/goal.ts";
import type { ModelBilling } from "../model/model-route.ts";
import type { FoundMeeting, Meeting, MeetingSearch, NewMeeting } from "./session-meetings.ts";
import { isUserItem, placedSeq, ROOM_SOURCES_FIELD, type Item, type NewItem } from "./items.ts";
import { plainMentions } from "./mention-text.ts";

export const LLM_CAPTURE_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const EPHEMERAL_SESSION_TTL_MS = 24 * 60 * 60_000;

export function promptEnvelopeBody(envelope: unknown): { hash: string; body: string } | null {
  if (envelope == null) return null;
  let body: string;
  try {
    body = JSON.stringify(envelope);
  } catch {
    return null;
  }
  if (body === undefined) return null;
  return { hash: createHash("sha256").update(body).digest("hex"), body };
}

export function contextSummary(item: Item): { throughSeq: number; text: string } | null {
  return item.kind === "ContextCompaction" && item.throughSeq !== null
    ? { throughSeq: item.throughSeq, text: item.text ?? "" }
    : null;
}

interface ContextWindow {
  items: Item[];
  totalItems: number;
}

export interface SessionWriter {
  sessionId: string;
  turnId?: string;
  runLeaseToken?: string;
}

export interface StoreOptions {
  now?: () => number;
}

interface ParticipantViewPatch {
  title?: string | null;
  archived?: boolean;
  color?: string | null;
  readAt?: number;
}

export interface NewSessionPin {
  text?: string;
  entrySeq?: number;
  addedBy: string;
}

export interface SessionPin extends NewSessionPin {
  id: string;
  sessionId: string;
  createdAt: number;
}

export const isWebThread = (threadRef: string): boolean => threadRef.startsWith("web:");

export interface ComputerToolCall {
  sessionId: string;
  title: string | null;
  at: number;
  tool: string;
  command: string | null;
  action: string | null;
  path: string | null;
  purpose: string | null;
  code: number | null;
  timedOut: boolean;
  result: string | null;
  isError: boolean;
}

export interface GetItemsOptions {
  sinceClear?: boolean;
  seqs?: readonly number[];
  targetSeqs?: readonly number[];
  createdThrough?: number;
  messagesOnly?: boolean | "user" | "assistant" | "chat";
  resultsFor?: readonly string[];
  transcript?: boolean;
  turnId?: string;
  sinceSeq?: number;
  beforeSeq?: number;
  limit?: number;
  oldestFirst?: boolean;
}

export type SessionCategory = "conversation" | "background";
export type SessionOriginFilter = SessionOrigin | "other_background";

interface ListLlmRequestsOptions {
  turnSeqs?: number[];
  orphans?: boolean;
  omitRequest?: boolean;
}

export interface SessionPage {
  limit: number;
  before?: { lastActivity: number; id: string };
  category?: SessionCategory;
  origin?: SessionOriginFilter;
  cronId?: string;
  signal?: AbortSignal;
}

export interface ScopeActivity {
  scopeId: ScopeId;
  conversations: number;
  crons: number;
  background: number;
  lastActivity: number;
}

export interface SpendRow {
  day: number;
  model: string | null;
  scopeId: ScopeId;
  origin: SessionOrigin;
  cronId: string | null;
  billing: ModelBilling | null;
  provider: string | null;
  calls: number;
  costUsd: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface LlmCallUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  costUsd: number;
}

export interface LlmTransportMeta {
  modelId?: string;
  headers?: Record<string, string>;
  billing?: ModelBilling;
  provider?: string;
}

export interface LlmRequestRecord {
  id: string;
  sessionId: string;
  turnSeq: number | null;
  step: number;
  model: string;
  scopeLabel: ScopeId;
  createdAt: number;
  promptHash: string | null;
  promptEnvelope?: unknown;
  truncated: boolean;
  usage: LlmCallUsage | null;
  transport: LlmTransportMeta | null;
}

export interface NewLlmRequest {
  turnSeq: number | null;
  step: number;
  model: string;
  scopeLabel: ScopeId;
  promptEnvelope?: unknown;
  truncated?: boolean;
  usage?: LlmCallUsage | null;
  transport?: LlmTransportMeta | null;
}

export interface Participant {
  sessionId: string;
  principalId: string;
}

export type SessionOrigin = "conversation" | "cron" | "webhook" | "monitor" | "loop" | "swarm";

const ORIGINS = "(cron|webhook|monitor|loop|swarm)";
const STABLE_ORIGIN_RE = new RegExp(`^agent:main:${ORIGINS}:[^:]+$`);
const BARE_ORIGIN_RE = new RegExp(`^${ORIGINS}:[^:]+(:.+)?$`);
const STABLE_CRON_ID_RE = /^agent:main:cron:([^:]+)$/;
const BARE_CRON_ID_RE = /^cron:([^:]+)(:.+)?$/;

export function sessionOrigin(threadRef: string | null | undefined): SessionOrigin {
  const stable = STABLE_ORIGIN_RE.exec(threadRef ?? "");
  if (stable) return stable[1] as SessionOrigin;
  const bare = BARE_ORIGIN_RE.exec(threadRef ?? "");
  if (bare) return bare[1] as SessionOrigin;
  return "conversation";
}

export function sessionCategory(origin: SessionOrigin): SessionCategory {
  return origin === "conversation" ? "conversation" : "background";
}

export function cronIdOf(threadRef: string | null | undefined): string | null {
  const m = STABLE_CRON_ID_RE.exec(threadRef ?? "") ?? BARE_CRON_ID_RE.exec(threadRef ?? "");
  return m ? m[1]! : null;
}

export interface SessionRef {
  id: string;
  threadRef: string;
  scopeId: ScopeId;
  type: SessionType;
  title?: string | null;
}

export interface DistinctScope {
  scopeId: ScopeId;
  channelName?: string;
}

export interface ParticipantPageQuery {
  limit: number;
  before?: { activity: number; id: string };
  archived?: boolean;
  pinned?: boolean;
  meeting?: boolean;
  surface?: string;
  scopeId?: ScopeId;
  titleQuery?: string;
  sessionIds?: readonly string[];
  bot?: string;
}

export interface ParticipantPage {
  sessions: Session[];
  next: { activity: number; id: string } | null;
}

export interface ToolStep {
  tool: string;
  at: number;
  purpose?: string;
}

export interface SessionDescendant {
  id: string;
  rootId: string;
  threadRef: string;
  parentId: string;
}

export interface ParticipantScope {
  scopeId: ScopeId;
  channelName?: string;
  sessionCount: number;
  lastActivityAt: number | null;
}

export interface SessionSearchRoom {
  scopeId: ScopeId;
  sessionId?: string;
  otherSessions: "none" | "surface";
}

export interface EntrySearchHit extends Pick<Session, "scopeId" | "title" | "channelName" | "surface" | "archived"> {
  sessionId: string;
  seq: number;
  type: "user" | "text" | "assistant";
  author?: string;
  text: string;
  createdAt: number;
  score: number;
  chatMatches: number;
}

export interface SessionSummary {
  id: string;
  type: SessionType;
  origin: SessionOrigin;
  scopeId: ScopeId;
  threadRef: string;
  source?: MessageSource;
  turns: number;
  messages: number;
  lastActivity: number;
  createdAt: number;
  firstMessage: string;
  lastMessage: string;
}

export function userMessagePreview(text: string, maxLen = 160): string {
  const plain = plainMentions(text);
  const kept =
    plain
      .split("\n\n")
      .filter((p) => !/^\s*\[/.test(p))
      .join("\n\n")
      .trim() || plain.trim();
  const oneLine = kept.replace(/\s+/g, " ").trim();
  return oneLine.length > maxLen ? oneLine.slice(0, maxLen - 1) + "…" : oneLine;
}

export const ENTRY_STRING_BUDGET = 2_000;
export const ENTRY_CHAR_BUDGET = 16_000;

export type TranscriptItem = Item & { truncated?: true; replacesSeq?: number };

const MESSAGE_MODEL_CONTEXT: ReadonlySet<string> = new Set([
  "environment",
  "environmentSnapshot",
  "conversationHeader",
  "appSource",
  "rosterSnapshot",
  "screenedLabels",
  "environmentLabels",
  "memoryRecall",
  "memoryRecallOutcomes",
  ROOM_SOURCES_FIELD,
]);
const MODEL_ONLY_FIELDS: Partial<Record<Item["kind"], ReadonlySet<string>>> = {
  UserMessage: MESSAGE_MODEL_CONTEXT,
  SteeringMessage: MESSAGE_MODEL_CONTEXT,
  AgentMessage: new Set(["screenedLabels"]),
  ContextCompaction: new Set(["environmentLabels", "lastUserAt"]),
  ToolResult: new Set([ROOM_SOURCES_FIELD]),
  Reasoning: new Set(["thinkingSignature"]),
};
const WALK_DEPTH = 8;

function shortenStrings(
  value: unknown,
  depth: number,
  budget: { left: number },
): { value: unknown; truncated: boolean } {
  if (typeof value === "string") {
    const keep = Math.max(0, Math.min(ENTRY_STRING_BUDGET, budget.left));
    budget.left -= Math.min(value.length, keep) + 2;
    return value.length > keep ? { value: value.slice(0, keep), truncated: true } : { value, truncated: false };
  }
  if (value === null || typeof value !== "object") {
    budget.left -= 8;
    return { value, truncated: false };
  }
  if (depth >= WALK_DEPTH) {
    const bytes = payloadBytes(value, depth);
    if (bytes > Math.min(ENTRY_STRING_BUDGET, budget.left)) return { value: null, truncated: true };
    budget.left -= bytes;
    return { value, truncated: false };
  }
  let truncated = false;
  budget.left -= 2;
  if (Array.isArray(value)) {
    const next: unknown[] = [];
    for (const item of value) {
      if (budget.left <= 0) {
        truncated = true;
        break;
      }
      const walked = shortenStrings(item, depth + 1, budget);
      truncated ||= walked.truncated;
      next.push(walked.value);
    }
    return truncated ? { value: next, truncated } : { value, truncated };
  }
  const next: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).sort(([, a], [, b]) => walkRank(a) - walkRank(b))) {
    if (budget.left <= 0) {
      truncated = true;
      break;
    }
    budget.left -= key.length + 4;
    const walked = shortenStrings(item, depth + 1, budget);
    truncated ||= walked.truncated;
    next[key] = walked.value;
  }
  return truncated ? { value: next, truncated } : { value, truncated };
}

function walkRank(value: unknown): number {
  if (typeof value === "string") return 1;
  return value !== null && typeof value === "object" ? 2 : 0;
}

function withoutModelContext(item: Item, fields: ReadonlySet<string>): TranscriptItem {
  if (!Object.keys(item.body).some((k) => fields.has(k))) return item;
  return {
    ...item,
    body: Object.fromEntries(Object.entries(item.body).filter(([k]) => !fields.has(k))),
    truncated: true,
  };
}

function projectItem(item: Item): TranscriptItem {
  const modelOnly = MODEL_ONLY_FIELDS[item.kind];
  const base = modelOnly ? withoutModelContext(item, modelOnly) : item;
  if (
    (base.kind !== "ToolCall" && base.kind !== "ToolResult") ||
    (base.kind === "ToolCall" && base.body.action === "post")
  )
    return base;
  const budget = { left: ENTRY_CHAR_BUDGET };
  const text = shortenStrings(base.text, 0, budget);
  const body = shortenStrings(base.body, 0, budget);
  if (!body.truncated && !text.truncated) return base;
  return { ...base, body: body.value as Record<string, unknown>, text: text.value as string | null, truncated: true };
}

function payloadBytes(value: unknown, depth: number): number {
  if (typeof value === "string") return value.length + 2;
  if (value === null || typeof value !== "object") return 8;
  if (depth >= WALK_DEPTH) {
    try {
      return JSON.stringify(value)?.length ?? 8;
    } catch {
      return 8;
    }
  }
  let bytes = 2;
  if (Array.isArray(value)) {
    for (const item of value) bytes += payloadBytes(item, depth + 1) + 1;
    return bytes;
  }
  for (const [key, item] of Object.entries(value)) bytes += key.length + payloadBytes(item, depth + 1) + 4;
  return bytes;
}

export function windowedTranscript(
  items: Item[],
  window?: { tailTurns?: number; sinceSeq?: number; beforeSeq?: number },
): { items: TranscriptItem[]; earlier: number } {
  if (window?.beforeSeq !== undefined) items = items.filter((e) => placedSeq(e) < window.beforeSeq!);
  let cut = 0;
  if (window?.sinceSeq !== undefined) {
    const at = items.findIndex((e) => e.seq >= window.sinceSeq!);
    cut = at < 0 ? items.length : at;
  } else if (window?.tailTurns !== undefined && window.tailTurns > 0) {
    let turns = 0;
    for (let i = items.length - 1; i >= 0; i--) {
      if (!isUserItem(items[i]!)) continue;
      if (++turns === window.tailTurns) {
        cut = i;
        break;
      }
    }
  }
  return { items: (cut > 0 ? items.slice(cut) : items).map(projectItem), earlier: cut };
}

export class DuplicateCallError extends Error {
  constructor(sessionId: string, callIds: readonly string[], options?: { cause?: unknown }) {
    super(`session ${sessionId} already records one of calls ${callIds.join(", ")}`, options);
    this.name = "DuplicateCallError";
  }
}

export interface ScreenedLabels {
  speakers?: Array<{ id: string; name: string }>;
  credentials?: Array<{ id: string; label: string }>;
}

export interface EnvironmentLabels {
  speakers?: Array<{ id: string; name: string }>;
  credentials?: Array<{ id: string; ownerId: string; label: string }>;
}

export interface SessionScreeningState {
  speakers: Array<{ id: string; name: string }>;
  credentials: Array<{ id: string; ownerId: string; label: string }>;
  screened?: ScreenedLabels;
  lastUserAt?: number;
}

interface SessionFacts {
  surfaceBinding?: Session["surfaceBinding"];
  context?: SpawnMeta;
  ephemeral?: true;
  fireAndForget?: true;
}

export interface SessionStore {
  tenantLookup: TenantLookup;
  openMeeting(tenant: Tenant, meeting: NewMeeting): Promise<Meeting>;
  getMeeting(tenant: Tenant, id: string): Promise<Meeting | null>;
  meetingRan(tenant: Tenant, id: string, step: "start" | "stop", runId: string): Promise<void>;
  meetingSeen(tenant: Tenant, id: string, at: number): Promise<boolean>;
  claimCheckIn(tenant: Tenant, id: string, slot: number): Promise<boolean>;
  endMeeting(tenant: Tenant, id: string, endedAt: number): Promise<number>;
  saveMeetingNotes(tenant: Tenant, id: string, person: string, notes: string): Promise<void>;
  searchMeetings(tenant: Tenant, person: string | null, search: MeetingSearch): Promise<FoundMeeting[]>;
  getOrCreateByThread(
    threadRef: string,
    type: SessionType,
    scopeId: ScopeId,
    channelName?: string,
    surface?: string,
    facts?: SessionFacts,
  ): Promise<Session>;
  ensureWebHomes(
    homes: readonly { threadRef: string; scopeId: ScopeId; principalId: string }[],
  ): Promise<Map<string, string>>;
  getByThread(threadRef: string): Promise<Session | null>;
  get(sessionId: string): Promise<Session | null>;
  getMany(refs: { ids: readonly string[]; threadRefs: readonly string[] }): Promise<Session[]>;
  userItemSeqs(
    ranges: readonly { sessionId: string; sinceSeq: number; throughSeq?: number }[],
  ): Promise<Array<{ sessionId: string; seq: number }>>;

  updateTitle(sessionId: string, title: string): Promise<void>;
  setParentSession(sessionId: string, parentSessionId: string | null): Promise<void>;
  setSpawnMeta(sessionId: string, meta: SpawnMeta): Promise<void>;
  setRuntime(sessionId: string, runtime: NonNullable<Session["runtime"]>): Promise<void>;
  setPersona(sessionId: string, personaId: string | null): Promise<void>;
  personasOfThreads(threadRefs: readonly string[]): Promise<Map<string, Set<string>>>;
  endedInFailure(sessionIds: readonly string[]): Promise<Set<string>>;
  childrenOf(parentSessionId: string): Promise<Session[]>;
  sideChatsOf(sessionId: string, principalId?: string): Promise<Session[]>;
  forkOrigin(tenant: Tenant, sessionId: string): Promise<Session | null>;
  updateSideChat(sessionId: string, patch: Partial<NonNullable<Session["sideChat"]>>): Promise<void>;
  updateForkProvenance(
    sessionId: string,
    provenance: {
      forkedFrom: { sessionId: string; title?: string | null };
      forkBoundarySeq: number;
      sideChat?: Session["sideChat"];
    },
  ): Promise<void>;

  append(writer: SessionWriter, item: NewItem, client?: PoolClient): Promise<Item>;
  appendMany(writer: SessionWriter, items: readonly NewItem[]): Promise<Item[]>;
  appendEdit(writer: SessionWriter, edit: NewItem<"Retraction">, replaces: number): Promise<Item | null>;
  appendCopies(writer: SessionWriter, items: readonly Item[]): Promise<Item[]>;
  getItems(sessionId: string, opts?: GetItemsOptions): Promise<Item[]>;
  turnRoomSources(tenant: Tenant, sessionId: string, turnId: string): Promise<ScopeId[]>;
  appendDelivery(writer: SessionWriter, item: NewItem): Promise<boolean>;
  countItemsBefore(sessionId: string, beforeSeq: number, principalId?: string): Promise<number>;
  getContextWindow(sessionId: string): Promise<ContextWindow>;
  latestRosterItem(sessionId: string): Promise<Item | undefined>;
  screeningState(tenant: Tenant, sessionId: string, includeSpeakers: boolean): Promise<SessionScreeningState>;
  getItem(sessionId: string, seq: number): Promise<Item | undefined>;
  latestItemSeq(sessionId: string): Promise<number>;
  appendClear(
    tenant: Tenant,
    writer: SessionWriter,
    clear: { text: string; busy: () => Promise<boolean>; carry: () => Promise<Record<string, unknown>> },
  ): Promise<"cleared" | "busy">;
  latestToolSteps(turnIds: readonly string[]): Promise<Map<string, ToolStep>>;
  goals(sessionIds: readonly string[]): Promise<Map<string, GoalRecord>>;
  setGoal(writer: SessionWriter, goal: GoalRecord, notices?: readonly NewItem[]): Promise<void>;

  recordLlmRequest(sessionId: string, rec: NewLlmRequest): Promise<LlmRequestRecord>;
  listLlmRequestsForTurns(turns: readonly { sessionId: string; turnSeq: number }[]): Promise<LlmRequestRecord[]>;
  listLlmRequests(sessionId: string, opts?: ListLlmRequestsOptions): Promise<LlmRequestRecord[]>;
  purgeLlmCaptures?(cutoff: number, opts?: { deadline?: number; stop?: () => boolean }): Promise<number>;

  addParticipant(sessionId: string, principalId: string, title?: string): Promise<void>;
  addParticipants(sessionIds: readonly string[], principalIds: readonly string[]): Promise<void>;
  removeParticipant(sessionId: string, principalId: string): Promise<void>;
  removeParticipants(sessionIds: readonly string[], principalIds: readonly string[], tenant?: Tenant): Promise<void>;
  listByParticipant(
    principalId: string,
    opts?: { limit?: number; botActor?: boolean; scopeId?: ScopeId; shared?: boolean },
  ): Promise<Session[]>;
  participantScopes(principalId: string): Promise<ParticipantScope[]>;
  listParticipantPage(principalId: string, query: ParticipantPageQuery): Promise<ParticipantPage>;
  botOverviewIds(tenant: Tenant, principalId: string, query: { surface?: string }): Promise<string[]>;
  descendantsOf(rootIds: readonly string[]): Promise<SessionDescendant[]>;
  inheritedOrigin(session: Pick<Session, "id" | "parentSessionId">): Promise<SessionOrigin>;
  listDescendantsForParticipant(principalId: string, ids: readonly string[]): Promise<Session[]>;
  getForParticipant(sessionId: string, principalId: string, opts?: { shared?: boolean }): Promise<Session | null>;
  getForParticipants(pairs: readonly { principalId: string; sessionId: string }[]): Promise<Array<Session | null>>;
  sameScopeAncestors(threadRefs: readonly string[]): Promise<Session[]>;

  dependentsOf(tenant: Tenant, sessionId: string): Promise<Array<Pick<Session, "id" | "threadRef">>>;
  deleteSession(sessionId: string): Promise<boolean>;
  deleteSessions(
    sessionIds: readonly string[],
    opts?: { scopeId?: ScopeId },
  ): Promise<{ outcome: "deleted" | "in_flight" | "not_found"; deleted: number }>;
  markEphemeralExpired(tenant: Tenant, sessionId: string): Promise<void>;
  deleteSessionIfEmpty(sessionId: string): Promise<boolean>;
  claimExpiredEphemeral(
    cutoff: number,
    limit?: number,
    afterId?: string,
  ): Promise<Array<{ tenantId: string; id: string }>>;

  updateParticipantView(sessionId: string, principalId: string, patch: ParticipantViewPatch): Promise<void>;

  pinSession(tenant: Tenant, scopeId: ScopeId, sessionId: string, pinnedBy: string): Promise<boolean>;
  unpinSession(tenant: Tenant, scopeId: ScopeId, sessionId: string): Promise<boolean>;
  listPinnedSessions(
    tenant: Tenant,
    scopes: readonly ScopeId[],
    principalId: string,
    opts?: { shared?: boolean; botActor?: boolean; limit?: number },
  ): Promise<Map<ScopeId, Session[]>>;

  addPin(sessionId: string, pin: NewSessionPin, maxPins?: number): Promise<SessionPin | null>;
  listPins(sessionId: string): Promise<SessionPin[]>;
  removePin(sessionId: string, pinId: string): Promise<boolean>;

  latestVisiblePromptAt(sessionId: string, principalId: string): Promise<number | undefined>;
  visibleItems(sessionId: string, principalId: string, opts?: GetItemsOptions): Promise<Item[]>;
  visibleItemsMany(
    sessionIds: readonly string[],
    principalId: string,
    limit: number,
    opts?: Pick<GetItemsOptions, "transcript">,
  ): Promise<Map<string, Item[]>>;

  recentPrompts(
    tenant: Tenant,
    principalIds: readonly string[],
    limit: number,
  ): Promise<{ text: string; repliedTo: string | null }[]>;

  searchEntries(
    principalId: string,
    query: string,
    limit?: number,
    botActor?: boolean,
    room?: SessionSearchRoom,
    shared?: boolean,
    signal?: AbortSignal,
  ): Promise<EntrySearchHit[]>;

  searchSessionTitles(
    principalId: string,
    query: string,
    limit?: number,
    botActor?: boolean,
    room?: SessionSearchRoom,
    shared?: boolean,
    signal?: AbortSignal,
  ): Promise<Session[]>;

  countSessions(): Promise<number>;

  listByScope(scope: ScopeId, opts?: { includeEphemeral?: boolean }): Promise<Session[]>;

  scopeHasSessions(scope: ScopeId): Promise<boolean>;

  personHasAuthoredTurns(tenant: Tenant, principalIds: readonly string[]): Promise<boolean>;

  personHasSentWebMessage(tenant: Tenant, principalIds: readonly string[]): Promise<boolean>;

  sessionsByThreadRefs(threadRefs: readonly string[]): Promise<SessionRef[]>;

  distinctScopes(): Promise<DistinctScope[]>;

  scopeSessionSummaries(scope: ScopeId, orgWide: boolean, page: SessionPage): Promise<SessionSummary[]>;

  scopeActivity(): Promise<ScopeActivity[]>;

  scopeConversationCount(scope: ScopeId): Promise<number>;

  toolCallsOnComputer(scope: ScopeId, sandboxId: string, since: number): Promise<ComputerToolCall[]>;

  spendRollup(range: { from: number; to: number }): Promise<SpendRow[]>;

  spendReport?(range: { from: number; to: number }): Promise<{ rows: SpendRow[]; asOf?: number }>;

  refreshSpendRollup?(): Promise<void>;

  listParticipants(): Promise<Participant[]>;

  distinctParticipants(only?: { tenant: Tenant; ids: readonly string[] }): Promise<string[]>;

  participantsOf(sessionId: string): Promise<string[]>;
  participantsOfMany(sessionIds: readonly string[]): Promise<Map<string, string[]>>;

  companionsOf(tenant: Tenant, principalId: string, now: number, limit: number): Promise<string[]>;

  shareChat(
    tenant: Tenant,
    rosterFrom: string | null,
    sessionIds: readonly string[],
    memberIds: readonly string[],
    scopeId: ScopeId,
    spawnMeta: ReadonlyMap<string, SpawnMeta>,
  ): Promise<void>;

  unshareChat(tenant: Tenant, sessionIds: readonly string[], memberId: string): Promise<void>;

  claimReplyNotifications(sessionId: string, minWorkMs: number): Promise<ReplyNotificationClaim[]>;
}

export interface ReplyNotificationClaim {
  principalId: string;
  title: string | null;
  text: string;
}
