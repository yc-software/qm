import type { Principal, ScopeId } from "../types.ts";
import { atLeast, type PersonaRole } from "../personas/persona-schema.ts";
import { actingScope, actsAsScope, parseScopeId, scopeId } from "../types.ts";
import { canonicalPerson, rosterIds, samePerson } from "../directory/person.ts";
import type { DirectoryMember, DirectoryStore } from "../directory/directory-store.ts";
import { swallowAs } from "../util/errors.ts";
import { type Tenant, ambientTenant } from "../tenants/context.ts";

type ManagedRoster = { members: string[]; version: string };
type RosterMember = { principalId: string; displayName?: string; type: string };

export interface ManagedGroupDirectory {
  recognizes(groupId: string): boolean;
  membership(groupId: string, principalId: string): Promise<boolean | undefined>;
  members(groupId: string): Promise<string[] | undefined>;
  version(groupId: string): Promise<string | undefined>;
  roster(groupId: string): Promise<{ members: string[]; version: string } | undefined>;
  withVersion<T>(groupId: string, version: string | undefined, fn: () => Promise<T>): Promise<T | undefined>;
}

export interface ScopeMembershipDeps {
  managedGroups?: Pick<ManagedGroupDirectory, "recognizes" | "membership" | "members">;
  directory?: {
    channelMember(channelId: string, principalId: string): Promise<boolean>;
    groupMember(groupId: string, principalId: string): Promise<boolean>;
    channelMembership(channelId: string, principalId: string): Promise<boolean | undefined>;
    groupMembership(groupId: string, principalId: string): Promise<boolean | undefined>;
    channelPrivacy?(channelId: string): Promise<boolean | undefined>;
    rosterCoversAudience?(channelId: string): Promise<boolean | undefined>;
    conversationMembers?(kind: "channel" | "group", id: string): Promise<RosterMember[] | undefined>;
    list?(): Promise<Array<{ principalId: string; displayName?: string }>>;
    rosterPrincipalIds?(kind: "channel" | "group", id: string): Promise<string[]>;
    get?(principalId: string): Promise<{ principalId?: string; slackId?: string } | null>;
  };
  identity?: {
    classify(externalId: string, isExternalGuest?: boolean): { type?: string; teamIds?: readonly string[] };
  };
  teams?: {
    memberTeams(tenant: Tenant, principalId: string, teamIds: readonly string[]): Promise<ReadonlySet<string>>;
  };
  sessions?: { participantScopes(principalId: string): Promise<readonly { scopeId: ScopeId }[]> };
  personas?: { role(principalId: string, personaId: string): Promise<PersonaRole | null> };
}

async function personaRoleAtLeast(
  deps: ScopeMembershipDeps,
  principalId: string,
  personaId: string,
  floor: PersonaRole,
): Promise<boolean> {
  return atLeast(await deps.personas?.role(principalId, personaId), floor);
}

export async function currentTeamMemberships(
  deps: Pick<ScopeMembershipDeps, "identity" | "teams">,
  principalId: string,
  teamIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (!deps.teams || !activePrincipal(deps, principalId)) return new Set();
  return deps.teams.memberTeams(ambientTenant(), principalId, teamIds);
}

async function teamMember(deps: ScopeMembershipDeps, principalId: string, teamId: string): Promise<boolean> {
  return (await currentTeamMemberships(deps, principalId, [teamId])).has(teamId);
}

function activePrincipal(deps: Pick<ScopeMembershipDeps, "identity">, principalId: string): boolean {
  const type = deps.identity?.classify(principalId).type;
  return type === undefined || type === "internal";
}

function principalOf(deps: Pick<ScopeMembershipDeps, "identity">, id: string, displayName?: string): Principal | null {
  const classified = deps.identity?.classify(id);
  if (classified?.type !== undefined && classified.type !== "internal") return null;
  return {
    id,
    type: "internal",
    ...(classified?.teamIds ? { teamIds: [...classified.teamIds] } : {}),
    ...(displayName ? { displayName } : {}),
  };
}

function completeMembers(
  deps: Pick<ScopeMembershipDeps, "identity">,
  items: readonly (string | RosterMember)[] | undefined,
): Principal[] | undefined {
  if (!items?.length) return undefined;
  const members = items.map((m) => {
    if (typeof m === "string") return principalOf(deps, m);
    return m.type === "internal" ? principalOf(deps, m.principalId, m.displayName) : null;
  });
  return members.some((m) => m === null) ? undefined : (members as Principal[]);
}

async function channelPrivacy(deps: ScopeMembershipDeps, ref: string): Promise<boolean | undefined> {
  return deps.directory?.channelPrivacy?.(ref).catch(swallowAs("scope membership: channel privacy", undefined));
}

export interface ScopeActorAccessDeps<M extends RosterMember = DirectoryMember> {
  managedGroups?: Pick<ManagedGroupDirectory, "recognizes" | "members">;
  directory?: {
    conversationMembers?(kind: "channel" | "group", id: string): Promise<M[] | undefined>;
  };
  identity?: ScopeMembershipDeps["identity"];
}

export interface ScopeActorAccess<M = DirectoryMember> {
  allowed: boolean;
  members?: Principal[];
  roster?: M[];
}

export async function resolveScopeActor<M extends RosterMember = DirectoryMember>(
  deps: ScopeActorAccessDeps<M>,
  kind: "channel" | "group",
  ref: string,
): Promise<ScopeActorAccess<M>> {
  if (!ref) return { allowed: false };
  if (kind === "group" && deps.managedGroups?.recognizes(ref)) {
    const ids = await deps.managedGroups.members(ref).catch(swallowAs("scope membership: managed group", undefined));
    const members = completeMembers(deps, ids);
    return members ? { allowed: true, members } : { allowed: false };
  }
  if (!deps.directory) return { allowed: true };
  const roster = await deps.directory
    .conversationMembers?.(kind, ref)
    .catch(swallowAs(`scope membership: ${kind} roster`, undefined));
  const members = completeMembers(deps, roster);
  return members && roster ? { allowed: true, roster, members } : { allowed: false };
}

async function currentSharedScopeMember(
  deps: ScopeMembershipDeps,
  kind: "channel" | "group",
  ref: string,
  principalId: string,
): Promise<boolean> {
  if (actsAsScope(principalId, scopeId(kind, ref))) return (await resolveScopeActor(deps, kind, ref)).allowed;
  if (!activePrincipal(deps, principalId)) return false;
  const member = await deps.directory?.get?.(principalId).catch(swallowAs("scope membership: directory lookup", null));
  const ids = [...new Set([principalId, member?.principalId, member?.slackId].filter((id): id is string => !!id))];
  const managed = kind === "group" && deps.managedGroups?.recognizes(ref);
  const membership = (id: string) => {
    if (managed) return deps.managedGroups!.membership(ref, id);
    return kind === "channel" ? deps.directory?.channelMember(ref, id) : deps.directory?.groupMember(ref, id);
  };
  for (const id of ids)
    if (
      (await membership(id)?.catch(swallowAs(`scope membership: ${managed ? "managed group" : kind}`, false))) === true
    )
      return true;
  return false;
}

async function sharedScopeMembership(
  deps: ScopeMembershipDeps,
  kind: "channel" | "group",
  ref: string,
  principalId: string,
): Promise<boolean | undefined> {
  if (actsAsScope(principalId, scopeId(kind, ref))) return (await resolveScopeActor(deps, kind, ref)).allowed;
  if (!activePrincipal(deps, principalId)) return false;
  if (kind === "group" && deps.managedGroups?.recognizes(ref))
    return (
      (await deps.managedGroups
        .membership(ref, principalId)
        .catch(swallowAs("scope membership: managed group", false))) === true
    );
  const membership =
    kind === "channel"
      ? deps.directory?.channelMembership(ref, principalId)
      : deps.directory?.groupMembership(ref, principalId);
  return membership?.catch(swallowAs(`scope membership: ${kind}`, undefined));
}

async function memberOfSharedScope(
  deps: ScopeMembershipDeps,
  kind: "channel" | "group",
  ref: string,
  principalId: string,
  fullScope: ScopeId,
): Promise<boolean> {
  const current = await sharedScopeMembership(deps, kind, ref, principalId);
  if (current !== undefined) return current;
  return (
    (
      await deps.sessions?.participantScopes(principalId).catch(swallowAs("scope membership: session lookup", []))
    )?.some((s) => s.scopeId === fullScope) === true
  );
}

export async function currentSharedScopesOf(
  sources: ScopeMembershipSources,
  principalId: string,
  scopes: readonly ScopeId[],
): Promise<ScopeId[]> {
  if (!scopes.length) return [];
  const isMember = createIsCurrentSharedScopeMember(await scopeMembershipSnapshot(sources, principalId, scopes));
  const held = await Promise.all(scopes.map((scope) => isMember(principalId, scope)));
  return scopes.filter((_, i) => held[i]);
}

export type CanReadScope = (principalId: string, targetScope: ScopeId) => Promise<boolean>;
export type IsCurrentSharedScopeMember = (principalId: string, scope: ScopeId) => Promise<boolean>;

export function createIsCurrentSharedScopeMember(deps: ScopeMembershipDeps): IsCurrentSharedScopeMember {
  return async function isCurrentSharedScopeMember(principalId, scope) {
    if (!principalId) return false;
    const { kind, ref } = parseScopeId(scope);
    return (kind === "channel" || kind === "group") && currentSharedScopeMember(deps, kind, ref, principalId);
  };
}

export function withSpeakerMembership(
  stored: IsCurrentSharedScopeMember | undefined,
  turn: { actorId: string; scopeId: ScopeId; verified: boolean },
): IsCurrentSharedScopeMember {
  return async (principalId, scope) =>
    (turn.verified && scope === turn.scopeId && samePerson(principalId, turn.actorId)) ||
    (await stored?.(principalId, scope)) === true;
}

export type CurrentScopeMembers = (scope: ScopeId) => Promise<Principal[] | undefined>;

export function createCurrentScopeMembers(deps: ScopeMembershipDeps, requireComplete = false): CurrentScopeMembers {
  return async function currentScopeMembers(scope): Promise<Principal[] | undefined> {
    const { kind, ref } = parseScopeId(scope);
    if (kind !== "channel" && kind !== "group") return undefined;
    if (requireComplete) return (await resolveScopeActor(deps, kind, ref)).members;
    if (kind === "group" && deps.managedGroups?.recognizes(ref))
      return ((await deps.managedGroups.members(ref)) ?? [])
        .map((id) => principalOf(deps, id))
        .filter((member): member is Principal => member !== null);

    if (!deps.directory?.list || !deps.directory.rosterPrincipalIds) return undefined;
    if (kind === "channel" && (await deps.directory.channelPrivacy?.(ref)) !== true) return undefined;
    if (kind === "channel" && (await deps.directory.rosterCoversAudience?.(ref)) === false) return [];

    const [candidates, roster] = await Promise.all([
      deps.directory.list(),
      deps.directory.rosterPrincipalIds(kind, ref).then((ids) => new Set(ids)),
    ]);
    const present = candidates
      .filter((member) => rosterIds(member.principalId).some((id) => roster.has(id)))
      .map((member) => principalOf(deps, member.principalId, member.displayName))
      .filter((member): member is Principal => member !== null);
    if (kind === "group" && present.length === 0) return undefined;
    return present;
  };
}

export function createCanReadScope(deps: ScopeMembershipDeps): CanReadScope {
  return async function canReadScope(principalId: string, targetScope: ScopeId): Promise<boolean> {
    if (!principalId) return false;
    const { kind, ref } = parseScopeId(targetScope);
    if (kind === "org") return deps.identity?.classify(principalId).type === "internal";
    if (kind === "personal") return samePerson(ref, principalId);
    if (kind === "team") return teamMember(deps, principalId, ref);
    if (kind === "persona") return personaRoleAtLeast(deps, principalId, ref, "read");
    if (kind === "group") return memberOfSharedScope(deps, kind, ref, principalId, targetScope);
    if (kind === "channel") {
      if (actsAsScope(principalId, targetScope)) return (await resolveScopeActor(deps, kind, ref)).allowed;
      if (await memberOfSharedScope(deps, kind, ref, principalId, targetScope)) return true;
      return (await channelPrivacy(deps, ref)) === false && activePrincipal(deps, principalId);
    }
    return false;
  };
}

export function createCanWriteScope(deps: ScopeMembershipDeps) {
  return async function canWriteScope(principalId: string, targetScope: ScopeId): Promise<boolean> {
    if (!principalId || !activePrincipal(deps, principalId)) return false;
    const { kind, ref } = parseScopeId(targetScope);
    if (kind === "org") return true;
    if (kind === "personal") return samePerson(ref, principalId);
    if (kind === "team") return teamMember(deps, principalId, ref);
    if (kind === "persona") return personaRoleAtLeast(deps, principalId, ref, "write");
    if (kind === "channel" || kind === "group") return currentSharedScopeMember(deps, kind, ref, principalId);
    return false;
  };
}

export type CanManageScope = (principalId: string, scope: ScopeId) => Promise<boolean>;

export function createMembershipControlsScope(deps: ScopeMembershipDeps) {
  return async function membershipControlsScope(scope: ScopeId): Promise<boolean> {
    const { kind, ref } = parseScopeId(scope);
    if (kind === "group") return true;
    return kind === "channel" && (await channelPrivacy(deps, ref)) === true;
  };
}

export function createCanManageScope(deps: ScopeMembershipDeps): CanManageScope {
  return async function canManageScope(principalId: string, scope: ScopeId): Promise<boolean> {
    if (!principalId || !activePrincipal(deps, principalId)) return false;
    const { kind, ref } = parseScopeId(scope);
    if (kind === "personal") return samePerson(ref, principalId);
    if (kind === "persona") return personaRoleAtLeast(deps, principalId, ref, "write");
    if (kind === "group") return currentSharedScopeMember(deps, kind, ref, principalId);
    if (kind === "channel")
      return (await channelPrivacy(deps, ref)) === true && currentSharedScopeMember(deps, kind, ref, principalId);
    return false;
  };
}

export type ManagesArtifactHome = (homeScopeId: ScopeId, createdBy: string, principalId: string) => Promise<boolean>;

export function createManagesArtifactHome(
  deps: ScopeMembershipDeps,
  canManageScope: CanManageScope,
): ManagesArtifactHome {
  return async function managesArtifactHome(homeScopeId, createdBy, principalId): Promise<boolean> {
    if (!principalId || !activePrincipal(deps, principalId)) return false;
    if (await canManageScope(principalId, homeScopeId)) return true;
    const { kind, ref } = parseScopeId(homeScopeId);
    if (kind === "team") return teamMember(deps, principalId, ref);
    if (!samePerson(createdBy, principalId)) return false;
    if (kind === "channel")
      return (
        (await channelPrivacy(deps, ref)) === false &&
        (!actsAsScope(principalId, homeScopeId) || (await resolveScopeActor(deps, "channel", ref)).allowed)
      );
    return false;
  };
}

export function rosterAdmits(roster: readonly string[], principalId: string, scope: ScopeId): boolean {
  if (!roster.length) return false;
  return actsAsScope(principalId, scope) || roster.some((member) => samePerson(member, principalId));
}

export async function rosterAudience(
  deps: { identity: { classify(principalId: string): Principal }; directory: Pick<DirectoryStore, "getMany"> },
  memberIds: readonly string[],
  actor: Principal,
): Promise<Principal[]> {
  const known = await deps.directory.getMany(memberIds.filter((memberId) => !samePerson(memberId, actor.id)));
  return memberIds.map((memberId) => {
    if (samePerson(memberId, actor.id)) return actor;
    const principal = deps.identity.classify(memberId);
    const displayName = known.get(memberId)?.displayName;
    return displayName ? { ...principal, displayName } : principal;
  });
}

type ScopeMembershipSources = Omit<ScopeMembershipDeps, "directory" | "managedGroups" | "personas" | "teams"> & {
  directory: Pick<DirectoryStore, "getMany" | "channelMemberships" | "groupMemberships"> &
    Partial<Pick<DirectoryStore, "conversationMembers">>;
  managedGroups?: Pick<ManagedGroupDirectory, "recognizes" | "members"> & {
    rostersMany(groupIds: readonly string[]): Promise<Map<string, ManagedRoster>>;
  };
  personas?: { roles(principalId: string): Promise<Map<string, PersonaRole>> };
  teams?: { memberTeams(principalId: string, teamIds: readonly string[]): Promise<ReadonlySet<string>> };
};

export async function scopeMembershipSnapshot(
  sources: ScopeMembershipSources,
  principalId: string,
  scopes: readonly ScopeId[],
  people: readonly string[] = [],
) {
  const refs = (kind: "channel" | "group" | "team") => [
    ...new Set(
      scopes.flatMap((scope) => {
        const parsed = parseScopeId(scope);
        return parsed.kind === kind ? [parsed.ref] : [];
      }),
    ),
  ];
  const channels = refs("channel");
  const groups = refs("group");
  const teamIds = refs("team");
  const { directory, managedGroups, personas, teams } = sources;
  const members = await directory
    .getMany([...new Set([principalId, ...people].flatMap((id) => [id, canonicalPerson(id)]))])
    .catch(swallowAs("scope membership: directory lookup", new Map<string, DirectoryMember>()));
  const member = members.get(principalId);
  const aliases = [...new Set([principalId, member?.principalId, member?.slackId].filter((id): id is string => !!id))];
  const acted = actingScope(principalId);
  const a = acted && scopes.includes(acted) ? parseScopeId(acted) : undefined;
  const actedRoom =
    a && (a.kind === "channel" || (a.kind === "group" && !managedGroups?.recognizes(a.ref)))
      ? { kind: a.kind, ref: a.ref }
      : undefined;
  const byAlias = <T>(load: (id: string) => Promise<Map<string, T>>, label: string) =>
    Promise.all(aliases.map(async (id) => [id, await load(id).catch(swallowAs(label, new Map<string, T>()))] as const));
  const [channelFacts, groupFacts, rosters, roles, memberTeams, actedRoster] = await Promise.all([
    byAlias((id) => directory.channelMemberships(channels, id), "scope membership: channel"),
    byAlias((id) => directory.groupMemberships(groups, id), "scope membership: group"),
    managedGroups
      ?.rostersMany(groups.filter((ref) => managedGroups.recognizes(ref)))
      .catch(swallowAs("scope membership: managed group", new Map<string, ManagedRoster>())),
    scopes.some((scope) => parseScopeId(scope).kind === "persona")
      ? personas?.roles(principalId).catch(swallowAs("scope membership: persona roles", new Map<string, PersonaRole>()))
      : undefined,
    teams
      ?.memberTeams(principalId, teamIds)
      .catch(swallowAs("scope membership: teams", new Set<string>() as ReadonlySet<string>)),
    actedRoom
      ? directory
          .conversationMembers?.(actedRoom.kind, actedRoom.ref)
          .catch(swallowAs(`scope membership: ${actedRoom.kind} roster`, undefined))
      : undefined,
  ]);
  const channelsBy = new Map(channelFacts);
  const groupsBy = new Map(groupFacts);
  const snapshot = {
    ...(sources.identity ? { identity: sources.identity } : {}),
    ...(teams
      ? {
          teams: {
            memberTeams: async () => memberTeams ?? new Set(),
          },
        }
      : {}),
    directory: {
      get: async (id: string) => members.get(id) ?? null,
      channelMember: async (ref: string, id: string) => channelsBy.get(id)?.get(ref)?.member === true,
      channelMembership: async (ref: string, id: string) => channelsBy.get(id)?.get(ref)?.membership,
      channelPrivacy: async (ref: string) => channelsBy.get(principalId)?.get(ref)?.isPrivate,
      conversationMembers: async (kind: "channel" | "group", ref: string) =>
        actedRoom?.kind === kind && actedRoom.ref === ref ? actedRoster : directory.conversationMembers?.(kind, ref),
      groupMember: async (ref: string, id: string) => groupsBy.get(id)?.get(ref)?.member === true,
      groupMembership: async (ref: string, id: string) => groupsBy.get(id)?.get(ref)?.membership,
    },
    ...(managedGroups
      ? {
          managedGroups: {
            ...managedGroups,
            members: async (ref: string) => rosters?.get(ref)?.members,
            membership: async (ref: string, id: string) =>
              rosters?.get(ref)?.members.some((member) => samePerson(member, id)),
          },
        }
      : {}),
    ...(personas ? { personas: { role: async (_id: string, persona: string) => roles?.get(persona) ?? null } } : {}),
  } satisfies ScopeMembershipDeps;
  return { ...snapshot, managedVersion: async (ref: string) => rosters?.get(ref)?.version };
}
