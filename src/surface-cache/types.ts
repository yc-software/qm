import type { PoolClient } from "pg";
import type { ClaimedRow } from "../tenants/claim.ts";
import type { Tenant } from "../tenants/context.ts";

export interface SurfaceKey {
  surface?: string;
  account?: string;
}

export interface SurfaceSource {
  account: string;
  workspace: string;
  assistant: string;
}

export interface CachedMessage extends SurfaceKey {
  container: string;
  ts: string;
  sub?: string;
  broadcast?: boolean;
  subtype?: string;
  authorId?: string;
  botId?: string;
  authorName?: string;
  text: string;
  replyCount?: number;
  files?: Array<{ fileId: string; name?: string; title?: string; size?: number; mimetype?: string }>;
  mentions?: Record<string, string>;
  self?: boolean;
  bot?: boolean;
  mentionsSelf?: boolean;
  editedAt?: number;
  deleted?: boolean;
  deletedAt?: number;
  handled?: boolean;
  ambientClaimed?: boolean;
  memoryClaimed?: boolean;
  createdAt: number;
}

export interface ContainerState {
  container: string;
  lastTs?: string;
  oldestTs?: string;
  name?: string;
  kind?: "channel" | "dm" | "group";
  source?: SurfaceSource;
  updatedAt: number;
}

export interface ActiveThread {
  container: string;
  sub: string;
  lastTs: string;
  messageCount: number;
  lastActivityAt: number;
}

export interface IngestEvent extends SurfaceKey {
  container: string;
  ts: string;
  sub?: string | null;
  broadcast?: boolean;
  subtype?: string;
  authorId?: string;
  botId?: string;
  authorName?: string;
  text?: string;
  raw?: Record<string, unknown>;
  mentions?: Record<string, string>;
  self?: boolean;
  bot?: boolean;
  mentionsSelf?: boolean;
  editedAt?: number;
  deleted?: boolean;
  handled?: boolean;
  ambientClaimed?: boolean;
  createdAt?: number;
  files?: Array<{ fileId: string; name?: string; title?: string; size?: number; mimetype?: string }>;
  members?: string[];
  containerName?: string;
  kind?: "channel" | "dm" | "group";
  source?: SurfaceSource;
}

interface RoomHold {
  container: string;
  source: SurfaceSource;
  left?: string;
}

export interface ContainerSummary extends ContainerState {
  members: string[];
  messageCount: number;
}

export interface ReadMessagesOpts extends SurfaceKey {
  at?: string;
  sub?: string | null;
  timestamps?: string[];
  tsSuffix?: string;
  oldestFirst?: boolean;
  channelHistory?: boolean;
  limit?: number;
  after?: string;
  before?: string;
  includeDeleted?: boolean;
  noFallback?: boolean;
  self?: boolean;
  engaged?: boolean;
}

interface RevisedSinceOpts extends SurfaceKey {
  thread?: string;
}

interface SearchVisibilityFilter {
  channels: readonly string[];
  groups: readonly string[];
  dmMemberRosters?: readonly (readonly string[])[];
}

export interface SearchOpts extends SurfaceKey {
  container?: string;
  visibility?: SearchVisibilityFilter;
  limit?: number;
}

export interface RecallRoomMessagesInput {
  containers: readonly string[];
  query: string;
  prior: readonly { container: string; ts: string }[];
  limit: number;
}

export interface RecalledRoomMessage {
  container: string;
  ts: string;
  text: string;
  matched: boolean;
}

export interface PassiveMemoryCursor {
  surface: string;
  account: string;
  container: string;
}

export interface PassiveMemoryRoom {
  surface: string;
  account: string;
  container: string;
  latestAt: number;
  kind?: "channel" | "dm" | "group";
}

export interface PassiveMemoryBatch extends PassiveMemoryRoom {
  messages: CachedMessage[];
}

export interface MemoryClaimTarget {
  surface: string;
  account: string;
  container: string;
  ts: string;
  editedAt?: number;
}

export type LiveFallback = (container: string, opts: ReadMessagesOpts) => Promise<CachedMessage[] | null>;

export type BeforeCommit = (client: PoolClient) => Promise<void>;

export interface SurfaceCache {
  ingest(
    events: IngestEvent[],
    opts?: { rooms?: readonly RoomHold[]; backfill?: boolean; beforeCommit?: BeforeCommit },
  ): Promise<{ upserted: number }>;
  markHandled(container: string, ts: string, key?: SurfaceKey): Promise<void>;
  claimForAmbient(container: string, timestamps: string[], key?: SurfaceKey): Promise<string[]>;
  claimPassiveMemoryTenants(): Promise<ClaimedRow[]>;
  readPendingPassiveMemoryRooms(
    tenant: Tenant,
    opts?: { after?: PassiveMemoryCursor; limit?: number },
  ): Promise<PassiveMemoryRoom[]>;
  readPendingPassiveMemoryMessages(
    tenant: Tenant,
    rooms: readonly PassiveMemoryCursor[],
  ): Promise<Map<string, CachedMessage[]>>;
  claimPendingMemoryRooms(tenant: Tenant, rooms: readonly PassiveMemoryCursor[]): Promise<void>;
  claimMemoryBatch(
    tenant: Tenant,
    targets: readonly MemoryClaimTarget[],
    opts?: {
      allOrNothing?: boolean;
      client?: { query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };
    },
  ): Promise<string[]>;
  readMessages(container: string, opts?: ReadMessagesOpts): Promise<CachedMessage[]>;
  revisedSince(container: string, since: number, opts?: RevisedSinceOpts): Promise<CachedMessage[]>;
  search(query: string, opts?: SearchOpts): Promise<CachedMessage[]>;
  recallRoomMessages(tenant: Tenant, input: RecallRoomMessagesInput): Promise<RecalledRoomMessage[]>;
  activeThreads(opts?: SurfaceKey & { container?: string; limit?: number }): Promise<ActiveThread[]>;
  members(container: string, key?: SurfaceKey, subset?: "internal"): Promise<string[]>;
  observeGroupMembers(
    tenant: Tenant,
    container: string,
    members: string[],
    internalMembers: string[],
    observedAt: number,
    key: SurfaceKey,
  ): Promise<void>;
  isMember(container: string, principalId: string, key?: SurfaceKey): Promise<boolean>;
  containerState(container: string, key?: SurfaceKey): Promise<ContainerState | null>;
  bots(container: string, key?: SurfaceKey): Promise<Array<{ id: string; name?: string }>>;
  listContainers(opts?: SurfaceKey & { limit?: number }): Promise<ContainerSummary[]>;
  close(): Promise<void>;
}
