import { rosterIds } from "./person.ts";
import type { TeamsBot } from "../surfaces/teams/ids.ts";
import type { Tenant } from "../tenants/context.ts";
import type { PrincipalType, ScopeId } from "../types.ts";

export async function hasChannelAccess(
  directory: Pick<DirectoryStore, "channelRosters"> | undefined,
  tenant: Tenant,
  channelId: string,
  owner: string,
) {
  const roster = (await directory?.channelRosters?.(tenant, [channelId], [owner]))?.get(channelId);
  if (!roster) throw new Error("Slack channel roster unavailable");
  return rosterIds(owner).some((id) => roster.includes(id));
}

export interface MemberRecallRoom {
  label: string;
  container?: string;
}

export interface DirectoryMember {
  principalId: string;
  displayName: string;
  type: PrincipalType;
  slackId?: string;
  avatarUrl?: string;
  isBot?: boolean;
}

export interface DirectoryChannel {
  channelId: string;
  name: string;
  isPrivate?: boolean;
  isExternal?: boolean;
}

export interface ScopeMembershipFacts {
  member: boolean;
  membership: boolean | undefined;
}

export interface ChannelMembershipFacts extends ScopeMembershipFacts {
  isPrivate: boolean | undefined;
}

export interface RosterCoverageRoom {
  surface: string;
  id: string;
  kind?: "channel" | "group";
}

export interface RosterCoverageInfo {
  kind: "channel" | "group";
  covers: boolean;
  isExternal: boolean;
  observed: boolean;
}

export interface RosterCoverageResult {
  rooms: Map<string, RosterCoverageInfo>;
  channelsSyncedAt?: number;
  groupsSyncedAt?: number;
}

export function rosterCoverageKey(surface: string, id: string): string {
  return `${surface}\0${id}`;
}

export interface ChannelMembership {
  channelId: string;
  principalId: string;
}

export interface GroupMembership {
  groupId: string;
  principalId: string;
}

export type GroupResolution = { kind: "one"; groupId: string } | { kind: "none" };

interface SignInTenant {
  id: string;
  brandName?: string;
  handle?: string;
}

export interface DirectoryMeta {
  workspaceUrl: string | null;
  appIconUrl: string | null;
}

export type RecipientResolution =
  { kind: "one"; member: DirectoryMember } | { kind: "ambiguous"; candidates: DirectoryMember[] } | { kind: "none" };

export type ChannelResolution =
  { kind: "one"; channel: DirectoryChannel } | { kind: "ambiguous"; candidates: DirectoryChannel[] } | { kind: "none" };

export interface DirectoryStore {
  replace(tenant: Tenant, members: DirectoryMember[], syncedAt?: number): Promise<boolean>;
  replaceChannels(
    tenant: Tenant,
    channels: DirectoryChannel[],
    channelMembers?: ChannelMembership[],
    syncedAt?: number,
    channelRosterIds?: string[],
    revocations?: ChannelMembership[],
    partial?: boolean,
  ): Promise<boolean>;
  list(principalIds?: readonly string[]): Promise<DirectoryMember[]>;
  people(tenant: Tenant, limit: number): Promise<DirectoryMember[]>;
  teammateName(tenant: Tenant, principalId: string): Promise<string | null>;
  listChannels(): Promise<DirectoryChannel[]>;
  getMany(principalIds: readonly string[]): Promise<Map<string, DirectoryMember>>;
  get(principalId: string): Promise<DirectoryMember | null>;
  getBySlackIds(slackIds: readonly string[]): Promise<Map<string, DirectoryMember>>;
  membersForSlackUser(slackUserId: string): Promise<DirectoryMember[]>;
  resolve(query: string): Promise<RecipientResolution>;
  resolveChannel(query: string): Promise<ChannelResolution>;
  channelMember(channelId: string, principalId: string): Promise<boolean>;
  channelMembership(channelId: string, principalId: string): Promise<boolean | undefined>;
  channelMemberships(channelIds: readonly string[], principalId: string): Promise<Map<string, ChannelMembershipFacts>>;
  channelMemberIds(channelId: string): Promise<string[] | undefined>;
  channelRosters?(
    tenant: Tenant,
    channelIds: readonly string[],
    principals?: readonly string[],
  ): Promise<Map<string, string[]>>;
  rosterPrincipalIds(kind: "channel" | "group", id: string): Promise<string[]>;
  channelPrivacy(channelId: string): Promise<boolean | undefined>;
  channelsByIds(tenant: Tenant, channelIds: readonly string[]): Promise<Map<string, DirectoryChannel>>;
  rosterCoversAudience(id: string, kind?: "channel" | "group"): Promise<boolean | undefined>;
  rosterCoverage(tenant: Tenant, rooms: readonly RosterCoverageRoom[]): Promise<RosterCoverageResult>;
  replaceGroups(
    tenant: Tenant,
    groupMembers: GroupMembership[],
    syncedAt?: number,
    groupIds?: string[],
    groupRosterIds?: string[],
    groupObservedIds?: string[],
  ): Promise<boolean>;
  upsertGroup(
    tenant: Tenant,
    groupId: string,
    principalIds: readonly string[] | undefined,
    surface: string,
    observedAt?: number,
  ): Promise<boolean>;
  resolveGroupByParticipants(participants: readonly string[], surface: string): Promise<GroupResolution>;
  groupMember(groupId: string, principalId: string): Promise<boolean>;
  groupMembership(groupId: string, principalId: string): Promise<boolean | undefined>;
  groupMemberships(groupIds: readonly string[], principalId: string): Promise<Map<string, ScopeMembershipFacts>>;
  listGroupsFor(principalId: string): Promise<string[]>;
  conversationMembers(kind: "channel" | "group", id: string): Promise<DirectoryMember[] | undefined>;
  groupRosters(groupIds: readonly string[]): Promise<Map<string, DirectoryMember[]>>;
  listChannelsFor(principalId: string, channelIds?: readonly string[]): Promise<DirectoryChannel[]>;
  memberRecallRooms?(
    tenant: Tenant,
    actorId: string,
    sessionId?: string,
    isActiveMember?: (principalId: string) => boolean,
    readableBots?: readonly { id: string; name: string }[],
  ): Promise<Map<ScopeId, MemberRecallRoom>>;
  setWorkspace(tenant: Tenant, meta: DirectoryMeta): Promise<void>;
  meta(): Promise<DirectoryMeta>;
  tenantsForEmail?(email: string): Promise<SignInTenant[]>;
  tenantsForPrincipal?(principal: string): Promise<SignInTenant[]>;
  setAppHandle?(handle: string): Promise<"ok" | "taken" | "app_taken">;
  setTeamsBot?(tenant: Tenant, bot: TeamsBot | null): Promise<"ok" | "taken">;
}

export const MAX_CANDIDATES = 10;
export const normDirectoryQuery = (s: string): string => s.trim().toLowerCase().replace(/^[@#]/, "");

export function pickMatch<T>(
  items: T[],
  query: string,
  id: (t: T) => string,
  label: (t: T) => string,
): { kind: "one"; item: T } | { kind: "ambiguous"; items: T[] } | { kind: "none" } {
  const q = normDirectoryQuery(query);
  if (!q) return { kind: "none" };
  const byId = items.find((t) => id(t).toLowerCase() === q);
  if (byId) return { kind: "one", item: byId };
  const exact = items.filter((t) => normDirectoryQuery(label(t)) === q);
  if (exact.length === 1) return { kind: "one", item: exact[0]! };
  if (exact.length > 1) return { kind: "ambiguous", items: exact.slice(0, MAX_CANDIDATES) };
  const prefix = items.filter((t) => normDirectoryQuery(label(t)).startsWith(q));
  const pool = prefix.length ? prefix : items.filter((t) => normDirectoryQuery(label(t)).includes(q));
  if (pool.length === 0) return { kind: "none" };
  if (pool.length === 1) return { kind: "one", item: pool[0]! };
  return { kind: "ambiguous", items: pool.slice(0, MAX_CANDIDATES) };
}
