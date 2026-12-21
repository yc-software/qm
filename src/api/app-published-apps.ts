import { validEmail } from "../identity/external-members.ts";
import { INVITE_EMAIL_NOT_CONFIGURED, renderInviteEmail } from "../admin/invite-email.ts";
import { appShareScope } from "../deploy/email-access.ts";
import { errMessage } from "../util/errors.ts";
import { DeployAccessError, type Reach } from "../deploy/deploy-service.ts";
import { mintDeployGitAccess, RENDER_DEPLOY_PRINCIPAL_PREFIX } from "../deploy/access-token.ts";
import { ensureSeededApp } from "../deploy/seeded-apps.ts";
import { botLimited } from "../runs/run-store.ts";
import { personSpokeTurn } from "../core/turn-origin.ts";
import { publisherAuthority } from "./artifact-share.ts";
import { selfReadAudience } from "../auth/self-read-audience.ts";
import {
  hydrateCapabilityMembers,
  scopeAuthorizationClaims,
  type CapabilityClaims,
  type ScopeAuthorizationClaims,
} from "../auth/capability-token.ts";

import type { Tenant } from "../tenants/context.ts";
import type {
  App,
  AppDeps,
  AppGitCaller,
  AppGitUrl,
  AppGitUrlOptions,
  ViewerApp,
  AppGitAccessScope as AppGitTokenBinding,
} from "./app-types.ts";
import { appView } from "./app-types.ts";
import type { AppHelpers } from "./app-helpers.ts";
import { appSubdomainUrlOf, type PublishedApp } from "../deploy/deploy-store.ts";
import { parseScopeId, personalScope } from "../types.ts";

export function createAppMethods(
  deps: AppDeps,
  h: AppHelpers,
): Pick<
  App,
  | "deploy"
  | "redeploy"
  | "listApps"
  | "getApp"
  | "shareApp"
  | "inviteToApp"
  | "appGrantees"
  | "appUrl"
  | "listAppsForViewer"
  | "effectiveAppPermission"
  | "appGitPermissionFor"
  | "appGitPermissionsFor"
  | "rollbackApp"
  | "canManageApp"
  | "archiveApp"
  | "restoreApp"
  | "renameApp"
  | "setAppDisplayName"
  | "setAppIcon"
  | "setAppAlwaysOn"
  | "setAppEmbedAncestors"
  | "setAppThumbnail"
  | "appThumbnail"
  | "canSetAppPublic"
  | "setAppPublic"
  | "setAppConnectors"
  | "ensureSeededApp"
  | "maintainApps"
  | "publishDueLiveEdits"
  | "appLiveEdit"
  | "reachApp"
  | "appLogsFor"
  | "appGitRepoPath"
  | "runAppGitPush"
  | "appGitUrlFor"
  | "authorizesAppGitAccess"
  | "reapIdleApps"
  | "listEnvironments"
  | "createEnvironment"
  | "resolveEnvironmentByName"
  | "attachScope"
> {
  const {
    authorizesCapabilityScope,
    authorizesInternalRoom,
    hasAttestedInternalActor,
    effectiveAppPermission,
    principalCanReadApp,
    principalGitPermission,
    appPermissions,
  } = h;
  async function forCaller(
    d: PublishedApp,
    caller: Pick<CapabilityClaims, "actorId" | "botActor" | "ephemeral">,
    permission: "read" | "write" | null,
  ): Promise<"read" | "write" | null> {
    if (permission === "write" && caller.ephemeral) return "read";
    if (permission !== "write" || caller.botActor !== true) return permission;
    return (await deps.deploy.canManageApp(d.id, caller)) ? "write" : "read";
  }
  async function callerGitPermissions(
    tenant: Tenant,
    publishedApps: readonly PublishedApp[],
    caller: Pick<CapabilityClaims, "actorId" | "botActor" | "ephemeral">,
  ): Promise<Array<"read" | "write" | null>> {
    const permissions = await appPermissions(tenant, publishedApps, caller.actorId);
    return Promise.all(publishedApps.map((d, i) => forCaller(d, caller, permissions[i]!)));
  }
  async function callerGitPermission(
    d: PublishedApp,
    caller: Pick<CapabilityClaims, "actorId" | "botActor" | "ephemeral">,
  ): Promise<"read" | "write" | null> {
    return forCaller(d, caller, await principalGitPermission(d, caller.actorId));
  }
  async function resolveAppGitBinding(
    caller: AppGitCaller,
  ): Promise<{ ok: true; binding: AppGitTokenBinding } | { ok: false }> {
    const botActor: Pick<AppGitTokenBinding, "botActor"> = caller.botActor ? { botActor: true } : {};
    await deps.identity.refresh?.(true);
    if (!("scopeId" in caller)) {
      if (!deps.identity.isInternal(deps.identity.classify(caller.actorId))) return { ok: false };
      return { ok: true, binding: caller.signedIn && !caller.botActor ? { publisherAuthority: true } : botActor };
    }
    const { inOwnPrivate, roomScope, internalRoom } = selfReadAudience(caller, caller.actorId);
    if (inOwnPrivate) {
      return (await authorizesCapabilityScope(scopeAuthorizationClaims(caller)))
        ? {
            ok: true,
            binding:
              publisherAuthority(caller) && caller.runId && caller.runAttempt
                ? { publisherRun: { id: caller.runId, attempt: caller.runAttempt } }
                : botActor,
          }
        : { ok: false };
    }
    if (!internalRoom || !roomScope || caller.scopeId !== roomScope) return { ok: false };
    const claims = await hydrateCapabilityMembers(scopeAuthorizationClaims(caller), deps.runs);
    if (!(await authorizesInternalRoom(claims))) return { ok: false };
    return {
      ok: true,
      binding: {
        scopeId: roomScope,
        ...(caller.scopeVersion ? { scopeVersion: caller.scopeVersion } : {}),
        ...botActor,
        ...(hasAttestedInternalActor(claims) ? { attestedRoomActor: true } : {}),
      },
    };
  }
  async function mintGitUrl(
    deploymentId: string,
    permission: "read" | "write",
    principalId: string,
    binding: AppGitTokenBinding,
    opts: AppGitUrlOptions,
  ): Promise<AppGitUrl> {
    const token = await mintDeployGitAccess(opts.secret, {
      deploymentId,
      permission,
      principalId,
      ...binding,
      exp: Date.now() + (opts.ttlMs ?? 60 * 60 * 1000),
    });
    const url = new URL(`/v1/apps/${encodeURIComponent(deploymentId)}/git`, opts.baseUrl);
    url.username = "app";
    url.password = token;
    return { url: url.toString(), permission };
  }
  const invitationLock = deps.advisoryLock;
  return {
    deploy(input) {
      return deps.deploy.deploy(input);
    },
    redeploy(id, input) {
      return deps.deploy.redeploy(id, input);
    },
    listApps() {
      return deps.deploy.listApps();
    },
    getApp(idOrName) {
      return deps.deploy.getApp(idOrName);
    },
    shareApp(idOrName, grantee, permission, actor, opts) {
      return deps.deploy.shareApp(idOrName, grantee, permission, actor, opts);
    },
    async inviteToApp(idOrName, rawEmail, actor, opts) {
      const email = rawEmail.trim().toLowerCase();
      if (!validEmail(email)) throw new Error("a valid email address is required");
      const grantee = await appShareScope(personalScope(email), "read");
      const publishedApp = await deps.deploy.getApp(idOrName);
      if (!publishedApp) throw new DeployAccessError("not_found", `no such app: ${idOrName}`);
      return invitationLock.withLock(`deployment-invite:${publishedApp.id}:${email}`, async () => {
        const previous = await deps.deploy.appGrantees(publishedApp.id);
        const alreadyShared = previous.some((g) => g.scope === grantee);
        const grantees = previous.some((g) => g.scope === grantee && g.permission === "read")
          ? previous
          : await deps.deploy.shareApp(publishedApp.id, grantee, "read", actor, opts);
        const appUrl = appSubdomainUrlOf(publishedApp, deps.deployAppsDomain);
        if (alreadyShared)
          return { grantees, invitation: { emailSent: false, alreadyShared: true, ...(appUrl ? { appUrl } : {}) } };
        let emailSent = false;
        let emailProblem: string | undefined;
        if (opts?.notify === false) emailProblem = "notify was false";
        else if (!deps.inviteMailer) emailProblem = INVITE_EMAIL_NOT_CONFIGURED;
        else if (!appUrl)
          emailProblem = "app URLs are not configured (set DEPLOY_APPS_DOMAIN); share the app link manually";
        else {
          try {
            await deps.inviteMailer.send({
              to: email,
              ...renderInviteEmail({
                to: email,
                brandName: publishedApp.displayName ?? publishedApp.name ?? "a shared app",
                invitedBy: actor.createdBy,
                signInUrl: appUrl,
                expiresAt: null,
                magicLink: false,
              }),
            });
            emailSent = true;
          } catch (e) {
            emailProblem = errMessage(e);
          }
        }
        return {
          grantees,
          invitation: { emailSent, ...(emailProblem ? { emailProblem } : {}), ...(appUrl ? { appUrl } : {}) },
        };
      });
    },
    appGrantees(idOrName) {
      return deps.deploy.appGrantees(idOrName);
    },
    appUrl(publishedApp) {
      return deps.deploy.appUrl?.(publishedApp);
    },
    async listAppsForViewer(tenant, viewer, git) {
      const publishedApps = await deps.deploy.listApps();
      const permissions = await callerGitPermissions(tenant, publishedApps, viewer);
      const binding =
        git && permissions.some((permission) => permission !== null) ? await resolveAppGitBinding(viewer) : null;
      return Promise.all(
        publishedApps.flatMap((d, i) => {
          const permission = permissions[i];
          if (!permission) return [];
          const webUrl = deps.deploy.appUrl?.(d);
          return [
            (async (): Promise<ViewerApp> => {
              const gitUrl =
                git && binding?.ok
                  ? (await mintGitUrl(d.id, permission, viewer.actorId, binding.binding, git)).url
                  : undefined;
              return { ...appView(d), permission, ...(webUrl ? { webUrl } : {}), ...(gitUrl ? { gitUrl } : {}) };
            })(),
          ];
        }),
      );
    },
    effectiveAppPermission(d, principalId) {
      return effectiveAppPermission(d, principalId);
    },
    async appGitPermissionFor(idOrName, viewer) {
      const publishedApp = await deps.deploy.getApp(idOrName);
      return publishedApp ? callerGitPermission(publishedApp, viewer) : null;
    },
    appGitPermissionsFor(tenant, publishedApps, viewer) {
      return callerGitPermissions(tenant, publishedApps, viewer);
    },
    rollbackApp(id, version, actor, change) {
      return deps.deploy.rollbackApp(id, version, { actor, ...change });
    },
    canManageApp(idOrName, caller, actingScopeId) {
      return deps.deploy.canManageApp(idOrName, caller, actingScopeId);
    },
    archiveApp(id) {
      return deps.deploy.archiveApp(id);
    },
    restoreApp(id, actorId) {
      return deps.deploy.restoreApp(id, actorId);
    },
    renameApp(id, name) {
      return deps.deploy.renameApp(id, name);
    },
    setAppDisplayName(id, displayName) {
      return deps.deploy.setAppDisplayName(id, displayName);
    },
    setAppIcon(id, icon, actorId) {
      return deps.deploy.setAppIcon(id, icon, actorId);
    },
    setAppAlwaysOn(id, alwaysOn) {
      return deps.deploy.setAppAlwaysOn(id, alwaysOn);
    },
    setAppEmbedAncestors(id, embedAncestors) {
      return deps.deploy.setAppEmbedAncestors(id, embedAncestors);
    },
    setAppThumbnail(id, thumbnail, actor) {
      return deps.deploy.setAppThumbnail(id, thumbnail, actor);
    },
    appThumbnail(id) {
      return deps.deploy.appThumbnail(id);
    },
    canSetAppPublic(idOrName, actor) {
      return deps.deploy.canSetAppPublic(idOrName, actor);
    },
    setAppPublic(idOrName, isPublic, actor) {
      return deps.deploy.setAppPublic(idOrName, isPublic, actor);
    },
    setAppConnectors(idOrName, connectors, actor) {
      return deps.deploy.setAppConnectors(idOrName, connectors, actor);
    },
    ensureSeededApp(person, seed, opts) {
      return ensureSeededApp(
        { deploy: deps.deploy, lock: deps.advisoryLock, publicWebUrl: deps.publicWebUrl },
        person,
        seed,
        opts,
      );
    },
    maintainApps() {
      return deps.deploy.maintainApps();
    },
    publishDueLiveEdits() {
      return deps.deploy.publishDueLiveEdits();
    },
    appLiveEdit(id) {
      return deps.deploy.liveEditOf(id);
    },
    async reachApp(id, principalId, opts): Promise<Reach> {
      if (opts?.bypassAcl) return deps.deploy.reachApp(id, principalId, opts);
      const publishedApp = await deps.deploy.getApp(id);
      if (!publishedApp) return { status: "not_found" };
      if (!(await principalCanReadApp(publishedApp, principalId))) return { status: "denied" };
      return deps.deploy.reachApp(id, principalId, { bypassAcl: true });
    },
    async appLogsFor(
      id,
      principalId,
      opts,
    ): Promise<{ status: "ok"; logs: string | null } | { status: "not_found" | "denied" }> {
      const publishedApp = await deps.deploy.getApp(id);
      if (!publishedApp) return { status: "not_found" };
      if (!(await principalCanReadApp(publishedApp, principalId))) return { status: "denied" };
      return { status: "ok", logs: await deps.deploy.appLogs(id, opts) };
    },
    appGitRepoPath(id) {
      return deps.deploy.gitRepoPath(id);
    },
    async runAppGitPush(id, actor, runReceivePack, scope) {
      const parsed = scope?.scopeId ? parseScopeId(scope.scopeId) : null;
      const groupRef = parsed?.kind === "group" && deps.managedGroups.recognizes(parsed.ref) ? parsed.ref : null;
      const binding = scope?.publisherRun;
      if (binding && !scope.scopeId && !scope.botActor)
        return deps.deploy.pushGit(id, runReceivePack, actor, {
          publisherAuthority: async () => {
            const run = await deps.runs.get(binding.id);
            return (
              !!run &&
              run.status === "running" &&
              !!run.leaseToken &&
              (run.leaseExpiresAt ?? 0) > Date.now() &&
              run.attempts === binding.attempt &&
              run.request.actor.id === actor &&
              !botLimited(run) &&
              personSpokeTurn(run.request, run.request.conversation.kind)
            );
          },
        });
      if (!groupRef) return deps.deploy.pushGit(id, runReceivePack, actor, scope);
      return deps.deploy.pushGit(
        id,
        async () => {
          const fenced = await deps.managedGroups.withVersion(groupRef, scope!.scopeVersion, runReceivePack);
          return fenced ?? { result: null as Awaited<ReturnType<typeof runReceivePack>>["result"], ok: false };
        },
        actor,
        scope,
      );
    },
    async appGitUrlFor(idOrName, caller, opts) {
      const resolved = await resolveAppGitBinding(caller);
      if (!resolved.ok) return null;
      const d = await deps.deploy.getApp(idOrName);
      if (!d) return null;
      const permission = await callerGitPermission(d, caller);
      if (!permission) return null;
      return mintGitUrl(d.id, permission, caller.actorId, resolved.binding, opts);
    },
    async authorizesAppGitAccess(id, principalId, permission, scope) {
      const d = await deps.deploy.getApp(id);
      if (!d) return false;
      if (!scope?.scopeId && (await deps.appGitPrincipals?.authorizes(d, principalId, permission)) === true) {
        return true;
      }
      if (principalId.startsWith(RENDER_DEPLOY_PRINCIPAL_PREFIX)) return false;
      await deps.identity.refresh?.(true);
      if (!scope?.scopeId) {
        if (!deps.identity.isInternal(deps.identity.classify(principalId))) return false;
      } else {
        const roomClaims: ScopeAuthorizationClaims = {
          actorId: principalId,
          scopeId: scope.scopeId,
          internalAudience: true,
          ...(scope.scopeVersion ? { scopeVersion: scope.scopeVersion } : {}),
          ...(scope.botActor ? { botActor: true } : {}),
          ...(scope.attestedRoomActor ? { members: [{ id: principalId, type: "internal" }] } : {}),
        };
        if (!(await authorizesInternalRoom(roomClaims))) return false;
      }
      const current = await callerGitPermission(d, {
        actorId: principalId,
        ...(scope?.botActor ? { botActor: true } : {}),
      });
      return permission === "write" ? current === "write" : current !== null;
    },
    reapIdleApps(ttlMs, now) {
      return deps.deploy.reapIdleApps(ttlMs, now);
    },

    async listEnvironments() {
      if (!deps.environments) return [];
      const envs = await deps.environments.list();
      const attachments = await deps.environments.attachmentsOf(envs.map((e) => e.id));
      return envs.map((environment) => ({
        environment,
        attachments: attachments.filter((a) => a.environmentId === environment.id),
      }));
    },
    async createEnvironment(input) {
      if (!deps.environments) throw new Error("environments not wired");
      const env = await deps.environments.create({
        id: input.scopeId,
        name: input.name,
        ownerActorId: input.actorId,
      });
      h.recordAudit({
        at: Date.now(),
        principalId: input.actorId,
        action: "environment_create",
        resource: env.id,
        scopeLabel: input.scopeId,
      });
      return env;
    },
    resolveEnvironmentByName(name) {
      if (!deps.environments) return Promise.resolve(null);
      return deps.environments.list(name).then((envs) => envs[0] ?? null);
    },
    async attachScope(input) {
      if (!deps.environments) throw new Error("environments not wired");
      await deps.environments.attach(input.scopeId, input.environmentId, input.actorId);
      h.recordAudit({
        at: Date.now(),
        principalId: input.actorId,
        action: "environment_attach",
        resource: input.environmentId,
        scopeLabel: input.scopeId,
      });
    },
  };
}
