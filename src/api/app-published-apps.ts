import { validEmail } from "../identity/external-members.ts";
import { INVITE_EMAIL_NOT_CONFIGURED, renderInviteEmail } from "../admin/invite-email.ts";
import { appShareScope } from "../deploy/email-access.ts";
import { errMessage } from "../util/errors.ts";
import { DeployAccessError, type Reach } from "../deploy/deploy-service.ts";
import { mintDeployGitAccess } from "../deploy/access-token.ts";
import { ensureSeededApp } from "../deploy/seeded-apps.ts";

import type { Tenant } from "../tenants/context.ts";
import type { App, AppDeps, SessionViewer, ViewerApp } from "./app-types.ts";
import { appView } from "./app-types.ts";
import type { AppHelpers } from "./app-helpers.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";
import { selfReadAudience } from "../auth/self-read-audience.ts";
import { appSubdomainUrlOf, type PublishedApp } from "../deploy/deploy-store.ts";
import { personalScope } from "../types.ts";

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
  const { effectiveAppPermission, principalCanReadApp, principalGitPermission, appPermissions } = h;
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
    caller: SessionViewer,
  ): Promise<Array<"read" | "write" | null>> {
    if ("scopeId" in caller && !(await h.roomAudience(caller)).internalRoom) return publishedApps.map(() => null);
    const permissions = await appPermissions(tenant, publishedApps, caller.actorId);
    return Promise.all(publishedApps.map((d, i) => forCaller(d, caller, permissions[i]!)));
  }
  async function callerGitPermission(d: PublishedApp, caller: SessionViewer): Promise<"read" | "write" | null> {
    if ("scopeId" in caller && !(await h.roomAudience(caller)).internalRoom) return null;
    return forCaller(d, caller, await principalGitPermission(d, caller.actorId));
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
      await deps.deploy.assertAppOwner(publishedApp, actor);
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
    async listAppsForViewer(tenant, viewer) {
      const publishedApps = await deps.deploy.listApps();
      const permissions = await callerGitPermissions(tenant, publishedApps, viewer);
      return publishedApps.flatMap((d, i): ViewerApp[] => {
        const permission = permissions[i];
        const webUrl = deps.deploy.appUrl?.(d);
        return permission ? [{ ...appView(d), permission, ...(webUrl ? { webUrl } : {}) }] : [];
      });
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
    rollbackApp(id, version, actor) {
      return deps.deploy.rollbackApp(id, version, actor ? { actor } : undefined);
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
    runAppGitPush(id, actor, runReceivePack) {
      return deps.deploy.pushGit(id, runReceivePack, actor);
    },
    async appGitUrlFor(idOrName, caller, opts) {
      let id = idOrName;
      let permission = opts.permission;
      if (!permission) {
        const d = await deps.deploy.getApp(idOrName);
        if (!d) return null;
        id = d.id;
        permission = (await callerGitPermission(d, caller)) ?? undefined;
        if (!permission) return null;
      }
      const audience = "scopeId" in caller ? selfReadAudience(caller, caller.actorId) : undefined;
      const scopeId = audience && !audience.inOwnPrivate ? audience.roomScope : undefined;
      const token = await mintDeployGitAccess(opts.secret, {
        deploymentId: id,
        permission,
        principalId: caller.actorId,
        ...(scopeId ? { scopeId } : {}),
        exp: Date.now() + (opts.ttlMs ?? 60 * 60 * 1000),
      });
      const url = new URL(`/v1/apps/${encodeURIComponent(id)}/git`, opts.baseUrl);
      url.username = "app";
      url.password = token;
      return { url: url.toString(), permission };
    },
    async authorizesAppGitAccess(id, principalId, permission, roomScope) {
      const d = await deps.deploy.getApp(id);
      if (!d) return false;
      const external = await deps.appGitPrincipals?.authorizes(d, principalId, permission);
      if (external !== undefined) return external;
      if (roomScope) {
        const roomCap: CapabilityClaims = {
          actorId: principalId,
          scopeId: roomScope,
          audienceScopeId: roomScope,
          internalAudience: true,
          exp: Number.MAX_SAFE_INTEGER,
        };
        if (!(await h.authorizesAudienceScope(roomCap, roomScope)) || !(await h.roomAudience(roomCap)).internalRoom)
          return false;
      }
      const current = await principalGitPermission(d, principalId);
      return permission === "write" ? current === "write" : current !== null;
    },
    reapIdleApps(ttlMs, now) {
      return deps.deploy.reapIdleApps(ttlMs, now);
    },

    async listEnvironments() {
      if (!deps.environments) return [];
      const envs = await deps.environments.list();
      return Promise.all(
        envs.map(async (environment) => ({
          environment,
          attachments: await deps.environments!.attachmentsFor(environment.id),
        })),
      );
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
      return deps.environments.list().then((envs) => envs.find((e) => e.name === name) ?? null);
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
