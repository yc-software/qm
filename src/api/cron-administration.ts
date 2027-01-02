import type { App, AppDeps } from "./app-types.ts";
import {
  asOrgAdmin,
  personOrOwningBot,
  scopeAuthorizationClaims,
  type ActingClaims,
  type CapabilityClaims,
} from "../auth/capability-token.ts";
import { actsAsScope, isSharedScope, parseScopeId, type Grant, type Permission, type ScopeId } from "../types.ts";
import { selfReadAudience } from "../auth/self-read-audience.ts";
import type { CronPatch } from "../cron/cron-store.ts";
import type { ScriptTrialCron } from "../cron/scheduler.ts";
import { samePerson, samePersonInDirectory } from "../directory/person.ts";
import { cronRef, encodeRef } from "../acl/resource-ref.ts";
import type { Tenant } from "../tenants/context.ts";
import { reportFailureAs } from "../util/errors.ts";
import { canAdministerLoop } from "./loop-administration.ts";
import {
  createCanManageScope,
  createCanReadScope,
  createCanWriteScope,
  createIsCurrentSharedScopeMember,
  createMembershipControlsScope,
  scopeMembershipSnapshot,
} from "../resolution/scope-membership.ts";
import type { Cron } from "../triggers/types.ts";

async function managesPersonaCron(
  app: Pick<App, "managesScope" | "membershipControlsScope" | "samePerson">,
  cron: Pick<Cron, "owner" | "ownerScopeId" | "loopId" | "botActor">,
  actorId: string,
  personaManagers: boolean,
): Promise<boolean> {
  if (parseScopeId(cron.ownerScopeId).kind !== "persona") return false;
  if (cron.loopId) return canAdministerLoop(app, cron, { actorId });
  return personaManagers && app.managesScope(actorId, cron.ownerScopeId);
}

export function startsCron(patch: { schedule?: unknown; enabled?: boolean; archived?: boolean }): boolean {
  return patch.schedule !== undefined || patch.enabled === true || patch.archived === false;
}

export function ownsGuestCron(cron: Cron, actor: ActingClaims) {
  return cron.ownerScopeId === actor.scopeId && samePerson(cron.owner, actor.actorId);
}

export async function ownsCron(
  app: Pick<App, "samePerson" | "isCurrentSharedScopeMember" | "membershipControlsScope" | "managesScope">,
  cron: Cron,
  actor: ActingClaims & { allowGuestActions?: true },
  isActor?: (id: string) => Promise<boolean>,
): Promise<boolean> {
  if (actor.allowGuestActions) return ownsGuestCron(cron, actor);
  const { actorId } = actor;
  if (actsAsScope(cron.owner, cron.ownerScopeId))
    return parseScopeId(cron.ownerScopeId).kind === "persona"
      ? app.managesScope(actorId, cron.ownerScopeId)
      : app.isCurrentSharedScopeMember(actorId, cron.ownerScopeId);
  if (!(await (isActor ? isActor(cron.owner) : app.samePerson(cron.owner, actorId)))) return false;
  return !(await app.membershipControlsScope(cron.ownerScopeId)) || app.managesScope(actorId, cron.ownerScopeId);
}

export async function cronTaskRewrite(
  app: Parameters<typeof ownsCron>[0] & Pick<App, "isOrgAdmin">,
  cron: Cron,
  editor: ActingClaims & Pick<CapabilityClaims, "fullAutonomy">,
): Promise<Pick<CronPatch, "owner" | "script" | "expectedAuthority" | "fullAutonomy">> {
  const expectedAuthority = { owner: cron.owner, ownerScopeId: cron.ownerScopeId };
  const written = {
    expectedAuthority,
    ...(cron.fullAutonomy === editor.fullAutonomy ? {} : { fullAutonomy: editor.fullAutonomy ?? null }),
  };
  if (actsAsScope(cron.owner, cron.ownerScopeId) || (await ownsCron(app, cron, editor))) return written;
  if (editor.scopeId === undefined && (await asOrgAdmin(app, editor))) return written;
  return { ...written, owner: editor.actorId, script: null };
}

export function cronTrialAudience(cron: ScriptTrialCron, capability: CapabilityClaims) {
  const { inOwnPrivate, internalRoom } = selfReadAudience(capability, capability.actorId);
  const sharedRoom = internalRoom && isSharedScope(capability.scopeId);
  const inHome = capability.audienceScopeId === cron.ownerScopeId && (inOwnPrivate || sharedRoom);
  if (!actsAsScope(cron.owner, cron.ownerScopeId)) return inHome ? "show" : "redact";
  if (parseScopeId(cron.ownerScopeId).kind === "persona") {
    const wearingPersona = sharedRoom && capability.personaScope === cron.ownerScopeId;
    return capability.personAuthority && (inOwnPrivate || wearingPersona) ? "redact" : "wrong_persona";
  }
  return sharedRoom && inHome ? "show" : "wrong_room";
}

type CronAdministrationApp = Pick<
  App,
  "samePerson" | "isCurrentSharedScopeMember" | "artifactGrantPermission" | "membershipControlsScope" | "managesScope"
>;

async function cronAuthority(
  app: CronAdministrationApp,
  cron: Cron,
  actor: Pick<CapabilityClaims, "actorId" | "botActor">,
  personaManagers: boolean,
  isActor?: (id: string) => Promise<boolean>,
): Promise<boolean> {
  const owns = () => (isActor ? isActor(cron.owner) : app.samePerson(cron.owner, actor.actorId));
  if (!(await personOrOwningBot(actor, owns, cron))) return false;
  if (await ownsCron(app, cron, actor, isActor)) return true;
  if (actsAsScope(cron.owner, cron.ownerScopeId) || cron.ownerScopeId.startsWith("personal:")) return false;
  if (await managesPersonaCron(app, cron, actor.actorId, personaManagers)) return true;
  if (await ownsCron(app, { ...cron, owner: cron.createdBy }, actor, isActor)) return true;
  return (await app.artifactGrantPermission(cron.ownerScopeId, encodeRef(cronRef(cron.id)), actor.actorId)) === "write";
}

export function canAdministerCron(
  app: CronAdministrationApp,
  cron: Cron,
  actor: Pick<CapabilityClaims, "actorId" | "botActor">,
  isActor?: (id: string) => Promise<boolean>,
): Promise<boolean> {
  return cronAuthority(app, cron, actor, true, isActor);
}

export async function administersCron(
  app: CronAdministrationApp & Pick<App, "isOrgAdmin">,
  cron: Cron,
  actor: Pick<CapabilityClaims, "actorId" | "botActor">,
): Promise<boolean> {
  return (await canAdministerCron(app, cron, actor)) || asOrgAdmin(app, actor);
}

export async function administersCronFires(
  app: CronAdministrationApp & Pick<App, "isOrgAdmin">,
  cron: Cron,
  actor: Pick<CapabilityClaims, "actorId" | "botActor">,
): Promise<boolean> {
  return (await cronAuthority(app, cron, actor, false)) || asOrgAdmin(app, actor);
}

export async function retiresCron(
  app: Parameters<typeof administersCron>[0] & Pick<App, "authorizesCapabilityScope">,
  cron: Cron,
  actor: Pick<CapabilityClaims, "actorId" | "botActor"> | CapabilityClaims,
): Promise<boolean> {
  if (await administersCron(app, cron, actor)) return true;
  if (actsAsScope(cron.owner, cron.ownerScopeId)) return false;
  if ("scopeId" in actor && !(await app.authorizesCapabilityScope(scopeAuthorizationClaims(actor)))) return false;
  const owns = () => app.samePerson(cron.owner, actor.actorId);
  return (await personOrOwningBot(actor, owns, cron)) && owns();
}

const grantKey = (r: { ownerScopeId: ScopeId; ref: string }) => `${r.ownerScopeId}\n${r.ref}`;

export async function cronAdministration(
  deps: AppDeps,
  tenant: Tenant,
  actor: Pick<CapabilityClaims, "actorId" | "botActor">,
  crons: readonly Cron[],
): Promise<boolean[]> {
  if (!crons.length) return [];
  const { actorId } = actor;
  const resources = crons
    .filter((c) => !c.ownerScopeId.startsWith("personal:"))
    .map((c) => ({ ownerScopeId: c.ownerScopeId, ref: encodeRef(cronRef(c.id)) }));
  const grants = resources.length
    ? ((await deps.acl?.find(tenant, { resources }).catch(reportFailureAs("cron grants", []))) ?? [])
    : [];
  const snapshot = await scopeMembershipSnapshot(
    {
      directory: deps.directory,
      identity: deps.identity,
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
    actorId,
    [...crons.map((c) => c.ownerScopeId), ...grants.map((g) => g.granteeScopeId)],
    crons.flatMap((c) => [c.owner, c.createdBy]),
  );
  const byCron = Map.groupBy(grants, grantKey);
  const canRead = createCanReadScope(snapshot);
  const canWrite = createCanWriteScope(snapshot);
  const manages = createCanManageScope(snapshot);
  const sharedMember = createIsCurrentSharedScopeMember(snapshot);
  const membership = createMembershipControlsScope(snapshot);
  const canUseWriteGrant = async (scope: ScopeId): Promise<boolean> => {
    if (await canWrite(actorId, scope)) return true;
    const { kind, ref } = parseScopeId(scope);
    if (kind !== "channel" || !deps.identity.isInternal(deps.identity.classify(actorId))) return false;
    return (await snapshot.directory.channelPrivacy?.(ref)) === false && canRead(actorId, scope);
  };
  const grantPermission = async (ownerScopeId: ScopeId, ref: string): Promise<Permission | null> => {
    let best: Permission | null = null;
    for (const g of byCron.get(grantKey({ ownerScopeId, ref })) ?? ([] as Grant[])) {
      if (g.permission !== "read" && g.permission !== "write") continue;
      if (g.permission === "write" && (await canUseWriteGrant(g.granteeScopeId))) return "write";
      best = "read";
    }
    return best;
  };
  const policy = {
    samePerson: (a: string, b: string) => samePersonInDirectory(snapshot.directory, a, b),
    isCurrentSharedScopeMember: (_actor: string, scope: ScopeId) => sharedMember(actorId, scope),
    membershipControlsScope: membership,
    managesScope: (_actor: string, scope: ScopeId) => manages(actorId, scope),
    artifactGrantPermission: (ownerScopeId: ScopeId, ref: string) => grantPermission(ownerScopeId, ref),
  };
  return Promise.all(crons.map((cron) => canAdministerCron(policy, cron, actor)));
}
