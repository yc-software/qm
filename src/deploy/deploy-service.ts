import { EXTERNAL_APP_SHARING_OFF } from "../feature-flags.ts";
import { notifyAppShared } from "./share-notice.ts";
import type { DeliveryStore } from "../delivery/delivery-store.ts";
import { EMBED_ANCESTORS_HINT, parseEmbedAncestors } from "./embed-ancestors.ts";
import { appShareScope } from "./email-access.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { join, dirname, resolve, relative, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import type { Grant, Permission, ScopeId } from "../types.ts";
import { isManageableCreationScope, parseScopeId, scopeId, personalScope } from "../types.ts";
import type { AclStore } from "../acl/acl-store.ts";
import { deployRef, encodeRef } from "../acl/resource-ref.ts";
import { bytes, normalizeRelPath } from "./deploy-fs.ts";
import { deployCurrentGitRef } from "./deploy-git-store.ts";
import { samePerson } from "../directory/person.ts";
import type { Icon } from "../util/icon.ts";
import { asOrgAdmin, personOrOwningBot, type CapabilityClaims } from "../auth/capability-token.ts";
import { CONNECTOR_HOSTS } from "../connectors/oauth.ts";
import { recordAuditInBinding, type AuditEvent, type AuditLog } from "../audit/audit-log.ts";
import {
  appUrlOf,
  currentVersionOf,
  inPublisherLibrary,
  needsPublisherVersion,
  isPersonalOwnerScope,
  isPublicApp,
  type DeployStore,
  type PublishedApp,
  type DeployEndpoint,
  type AppDraft,
  type AppVersion,
} from "./deploy-store.ts";
import type { DeployProfile, DeployProvider } from "./deploy-provider.ts";
import type { LeaderLease } from "../persistence/leader-lease.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import { createKeyedQueue } from "../util/async.ts";
import { errMessage, reportFailure, swallow } from "../util/errors.ts";
import { pgTextSafe } from "../util/text.ts";
import { isUuid } from "../../plugins/chassis/src/uuid.ts";
import { claimThenBind } from "../tenants/claim.ts";
import { assertAppLabelFits } from "../tenants/settings.ts";
import { createLiveEdits, type LiveEditSaved } from "./live-edits.ts";
import { ambientTenant, type Tenant } from "../tenants/context.ts";

export interface DeployFile {
  path: string;
  data: string | Uint8Array;
}

export interface AppChange {
  botActor?: boolean;
  publisherAuthority?: boolean | (() => Promise<boolean>);
}

export interface RedeployInput extends AppChange {
  entrypoint: string;
  files: DeployFile[];
  homeFiles?: DeployFile[];
  env?: Record<string, string>;
  stampEnv?: Record<string, string>;
  alwaysOn?: boolean;
  actor?: string;
}

export interface DeployInput extends RedeployInput {
  ownerScopeId: ScopeId;
  createdBy: string;
  createdInScope?: ScopeId;
  name?: string;
  thumbnail?: string;
  seed?: string;
  seedHash?: string;
}

export type Reach =
  { status: "ok"; id: string; endpoint: DeployEndpoint } | { status: "denied" } | { status: "not_found" };

type PublishedAppWithLiveEdit = PublishedApp & { liveEdit?: LiveEditSaved };

export interface AppSourceReader {
  commit: string;
  source(paths?: string[], commit?: string): Promise<AppSource>;
}

export interface AppSource {
  commit: string;
  tree: Array<{ path: string; sha: string; size: number }>;
  files: Array<{ path: string; data: Uint8Array }>;
}

export interface SourceEdit {
  files: DeployFile[];
  deletedPaths: string[];
}

export interface SourceSaved {
  saved: Array<{ path: string; sha: string }>;
  deleted: string[];
  version: number;
  liveEdit?: LiveEditSaved;
}

export interface ExpectedApp {
  id: string;
  version: number;
  draftCommit?: string;
}

export interface DeployOrUpdateInput extends AppChange {
  expected?: ExpectedApp;
  ownerScopeId: ScopeId;
  createdBy: string;
  name?: string;
  entrypoint?: string;
  files?: DeployFile[];
  homeFiles?: DeployFile[];
  env?: Record<string, string>;
  stampEnv?: Record<string, string>;
  renameFrom?: string;
  rollbackTo?: number;
  createdInScope?: ScopeId;
  alwaysOn?: boolean;
  embedAncestors?: string[];
  thumbnail?: string;
}

export interface AppActor {
  createdBy: string;
  botActor?: boolean;
}

export type SigningAppActor = AppActor & { signOff: (summary: string) => Promise<boolean> };

export interface ReachOptions {
  bypassAcl?: boolean;
}

export interface DeployService {
  readonly providerProfile: DeployProfile;
  deploy(input: DeployInput): Promise<PublishedApp>;
  redeploy(id: string, input: RedeployInput): Promise<PublishedAppWithLiveEdit>;
  getApp(idOrName: string): Promise<PublishedApp | null>;
  seededApp(createdBy: string, seed: string): Promise<PublishedApp | null>;
  setAppSeedHash(id: string, seedHash: string): Promise<void>;
  appUrl?(d: PublishedApp): string | undefined;
  listApps(): Promise<PublishedApp[]>;
  listOwnedAppsInScope: DeployStore["listOwnedAppsInScope"];
  rollbackApp(id: string, version: number, options?: AppChange & { alwaysOn?: boolean; actor?: string }): Promise<void>;
  archiveApp(id: string): Promise<void>;
  restoreApp(id: string, actorId?: string): Promise<PublishedApp>;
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

  maintainApps(): Promise<number>;
  publishDueLiveEdits(): Promise<number>;
  liveEditOf(idOrName: string): Promise<{ draft: AppDraft | null } | null>;
  reachApp(idOrName: string, principalId: string, opts?: ReachOptions): Promise<Reach>;
  appLogs(idOrName: string, opts: { tailLines: number }): Promise<string | null>;
  gitRepoPath(idOrName: string): Promise<string | null>;
  pushGit<T>(
    id: string,
    runReceivePack: () => Promise<{ result: T; ok: boolean }>,
    actor?: string,
    change?: AppChange,
  ): Promise<T>;
  source(idOrName: string, paths?: string[], commit?: string): Promise<AppSource | null>;
  sourceReader(
    idOrName: string,
    caller: Pick<CapabilityClaims, "actorId" | "botActor">,
    actingScopeId?: ScopeId,
  ): Promise<AppSourceReader | null>;
  editSource(
    idOrName: string,
    actor: string,
    edit: (read: (paths: string[]) => Promise<AppSource>) => Promise<SourceEdit>,
    change?: AppChange,
  ): Promise<SourceSaved>;
  reapIdleApps(ttlMs: number, now?: number): Promise<number>;
  deployOrUpdate(input: DeployOrUpdateInput): Promise<PublishedAppWithLiveEdit>;
  appGrantees(idOrName: string): Promise<AppGrantee[]>;
  canManageApp(
    idOrName: string,
    caller: Pick<CapabilityClaims, "actorId" | "botActor">,
    actingScopeId?: ScopeId,
  ): Promise<boolean>;
  shareApp(
    idOrName: string,
    grantee: ScopeId,
    permission: Permission | null,
    actor: AppActor,
    opts?: { notify?: boolean },
  ): Promise<AppGrantee[]>;
  assertShareAllowed(
    d: PublishedApp,
    grantee: ScopeId,
    permission: Permission | null,
    grantedBy: string,
  ): Promise<void>;
  transferAppOwner(
    idOrName: string,
    toScope: ScopeId,
    actor: { callerId: string; actingScopeId?: ScopeId },
  ): Promise<PublishedApp>;
}

export interface AppGrantee {
  scope: ScopeId;
  permission: Permission;
}

const PUBLIC_LINKS_UNAVAILABLE =
  "This instance serves apps at /d/<app>/ on its own domain, which always requires sign-in, so a public link would still ask visitors to sign in. Public links need an apps domain: set DEPLOY_APPS_DOMAIN to a domain with a wildcard DNS record routed to the portal, and AWS_DEPLOY_GATE_SECRET.";

export type DeployAccessErrorCode =
  "not_found" | "forbidden" | "external_sharing_disabled" | "public_links_unavailable" | "unknown_connector";

export class DeployAccessError extends Error {
  readonly code: DeployAccessErrorCode;
  constructor(code: DeployAccessErrorCode, message: string) {
    super(message);
    this.name = "DeployAccessError";
    this.code = code;
  }
}

export interface DeployServiceDeps {
  deliveries?: DeliveryStore;
  deployAppsDomain?: string;
  publicLinksAvailable?: boolean;
  publicWebUrl?: string;
  deployStore: DeployStore;
  provider: DeployProvider;
  deployDir: string;
  auditLog: AuditLog;
  acl: AclStore;
  leaderLease: LeaderLease;
  advisoryLock: AdvisoryLock;
  canReadScope?: (principalId: string, scopeId: ScopeId) => Promise<boolean>;
  canWriteAnyScope?: (principalId: string, scopes: ScopeId[]) => Promise<boolean>;
  canManageEmail?: (email: string) => Promise<boolean>;
  externalSharingAllowed?: (ownerScopeId: ScopeId) => Promise<boolean>;
  managesArtifactHome?: (homeScopeId: ScopeId, createdBy: string, principalId: string) => Promise<boolean>;
  isOrgAdmin?: (principalId: string) => Promise<boolean>;
  appEnv?: (publishedApp: PublishedApp) => Promise<Record<string, string>>;
}

const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

function assertAppSize(sizes: readonly number[], maxBytes: number | undefined): void {
  if (!maxBytes) return;
  const total = sizes.reduce((sum, n) => sum + n, 0);
  if (total > maxBytes) {
    throw new Error(
      `the app is too large to publish: ${total} bytes, maximum ${maxBytes} bytes — publish fewer or smaller files`,
    );
  }
}

const fileSizes = (files: readonly DeployFile[] | undefined): number[] =>
  (files ?? []).map((f) => (typeof f.data === "string" ? Buffer.byteLength(f.data) : f.data.byteLength));

function validateName(name: string): void {
  if (isUuid(name)) throw new Error(`invalid app name (looks like an id): ${name}`);
  if (!NAME_RE.test(name)) {
    throw new Error(
      `invalid app name "${name}": use 2-40 chars, lowercase letters/digits/hyphens, no leading/trailing hyphen`,
    );
  }
  assertAppLabelFits(name);
}

const DISPLAY_NAME_MAX = 60;
function validateDisplayName(displayName: string): void {
  if (/[\u0000-\u001f\u007f]/.test(displayName)) throw new Error("invalid display name: no control characters");
  if (displayName.length > DISPLAY_NAME_MAX) throw new Error(`display name too long (max ${DISPLAY_NAME_MAX} chars)`);
}

export const THUMBNAIL_MAX_BYTES = 32 * 1024;
function validateThumbnail(thumbnail: string): void {
  if (!pgTextSafe(thumbnail).trim()) throw new Error("thumbnail must be a non-empty HTML document");
  const size = Buffer.byteLength(thumbnail);
  if (size > THUMBNAIL_MAX_BYTES)
    throw new Error(
      `thumbnail is ${size} bytes; THUMBNAIL_MAX_BYTES allows ${THUMBNAIL_MAX_BYTES}, because the Apps page loads one for every card in view`,
    );
}

export function appTransferPolicy(app: Pick<PublishedApp, "ownerScopeId" | "createdBy">, toScope: ScopeId) {
  const moving = app.ownerScopeId !== toScope;
  const disclosure = {
    rights: "ownership",
    previousOwner: moving ? "write" : "unchanged",
    otherAclGrants: "retained",
    clearPublicAccessIfSet: moving && !isPersonalOwnerScope(toScope),
    withdrawPublisherConnectorsIfLent:
      moving && !inPublisherLibrary({ ownerScopeId: toScope, createdBy: app.createdBy }),
  } as const;
  return {
    disclosure,
    grantDisposition: (grant: Grant) =>
      grant.granteeScopeId === toScope ? disclosure.rights : disclosure.otherAclGrants,
  };
}

export function appEntrypoint(d: PublishedApp | null): string | undefined {
  return currentVersionOf(d)?.entrypoint || undefined;
}

function requiredEntrypoint(input: string | undefined, d: PublishedApp | null): string {
  const entrypoint = input ?? appEntrypoint(d);
  if (!entrypoint) throw new Error('publish requires an entrypoint, e.g. "node server.js"');
  return entrypoint;
}

export function createDeployService(deps: DeployServiceDeps): DeployService {
  const leaderLease = deps.leaderLease;
  const advisoryLock = deps.advisoryLock;
  const deployQueue = createKeyedQueue();
  const externalSharingAllowed = (ownerScopeId: ScopeId): Promise<boolean> =>
    deps.externalSharingAllowed?.(ownerScopeId) ?? Promise.resolve(false);
  async function assertShareAllowed(
    d: PublishedApp,
    grantee: ScopeId,
    permission: Permission | null,
    grantedBy: string,
  ) {
    if (permission === null) return;
    if (d.connectors && !samePerson(d.createdBy, grantedBy))
      throw new DeployAccessError(
        "forbidden",
        `only the person who published "${d.name ?? d.id}" can share it while it borrows their connectors`,
      );
    const { kind, ref } = parseScopeId(grantee);
    if (kind !== "personal" || !ref?.includes("@")) return;
    if ((await deps.canManageEmail?.(ref)) || (await externalSharingAllowed(d.ownerScopeId))) return;
    throw new DeployAccessError("external_sharing_disabled", EXTERNAL_APP_SHARING_OFF);
  }
  const recordAudit = (e: AuditEvent): void => recordAuditInBinding(deps.auditLog, e);
  async function withdrawLoan(d: PublishedApp, actor: string | undefined, detail: string): Promise<void> {
    if (!d.connectors) return;
    await deps.deployStore.setConnectors(d.id, undefined);
    recordAudit({
      at: Date.now(),
      principalId: actor ?? "unknown",
      action: "deploy_connectors",
      resource: appRef(d.id),
      scopeLabel: d.ownerScopeId,
      detail,
    });
  }
  async function assertAppActor(d: PublishedApp, actorId: string | undefined, change: AppChange) {
    if (
      change.botActor &&
      (!actorId ||
        !(await personOrOwningBot({ actorId, botActor: true }, async () => samePerson(d.createdBy, actorId), d)))
    )
      throw new DeployAccessError("forbidden", `not authorized to manage app: ${d.name ?? d.id}`);
  }

  async function prepareVersion(
    d: PublishedApp,
    actor: string | undefined,
    change: AppChange,
    replacement = false,
    target?: AppVersion,
  ) {
    await assertAppActor(d, actor, change);
    const authority = change.publisherAuthority;
    const publisher =
      !change.botActor &&
      samePerson(actor, d.createdBy) &&
      (typeof authority === "function" ? await authority() : authority === true);
    const botActor = !!(
      change.botActor ||
      target?.botActor ||
      (currentVersionOf(d)?.botActor && !(publisher && replacement))
    );
    const beforeApply = async () => {
      if (!publisher || botActor)
        await withdrawLoan(d, actor, "withdrawn: version changed without publisher authority");
    };
    return { botActor, beforeApply };
  }

  const eachRunning = (work: (d: PublishedApp) => Promise<void>) =>
    claimThenBind(deps.deployStore.claimTenants, async () => {
      for (const d of await deps.deployStore.list()) if (d.status === "running") await work(d);
    });
  function withDeployLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    return deployQueue(id, () => advisoryLock.withLock(`deploy:${id}`, fn));
  }

  const withAppEnv = async (d: PublishedApp, version: AppVersion): Promise<AppVersion> => {
    const appEnv = await deps.appEnv?.(d);
    return appEnv && Object.keys(appEnv).length ? { ...version, env: { ...version.env, ...appEnv } } : version;
  };

  const applyVersion = async (id: string, version: AppVersion, alwaysOn?: boolean): Promise<DeployEndpoint> => {
    const stored = (await deps.deployStore.get(id))!;
    const d = alwaysOn === undefined ? stored : { ...stored, alwaysOn };
    version = await withAppEnv(d, version);
    let endpoint: DeployEndpoint;
    if (deps.provider.applyBundle && version.commit) {
      endpoint = await deps.provider.applyBundle(d, version, await deps.deployStore.bundleOf(id, version.commit));
    } else {
      let materialized = version;
      if (version.commit) {
        const files = await deps.deployStore.filesOf(id, version.commit);
        materialized = { ...version, snapshotDir: await snapshotFiles(deps.deployDir, files) };
      }
      endpoint = await deps.provider.apply(d, materialized);
    }
    if (alwaysOn !== undefined) await deps.deployStore.setAlwaysOn(id, alwaysOn);
    if (endpoint.image && endpoint.image !== version.image) {
      await deps.deployStore.setVersionImage(id, version.version, endpoint.image);
    }
    return endpoint;
  };

  const markVersionRunning = async (
    id: string,
    version: number,
    endpoint: DeployEndpoint,
    placedCommit?: string,
  ): Promise<void> => {
    await deps.deployStore.setEndpoint(id, endpoint);
    await deps.deployStore.setStatus(id, "running");
    await deps.deployStore.setAppliedVersion(id, version, placedCommit);
  };

  const liveEdits = createLiveEdits({
    deployStore: deps.deployStore,
    provider: deps.provider,
    recordAudit,
    leaderLease,
    withDeployLock,
    applyVersion: (id, version) => applyVersion(id, version),
    markVersionRunning,
    withAppEnv,
  });

  const publishCommit = async (
    before: PublishedApp,
    commit: string,
    audit: { principalId: string; action: "deploy_git_push" | "deploy_version" },
    version: Awaited<ReturnType<typeof prepareVersion>>,
  ): Promise<AppVersion | null> => {
    await version.beforeApply();
    const v = await deps.deployStore.addVersionFromCommit(before.id, commit, version.botActor);
    if (!v) return null;
    await deps.deployStore.deleteDraft(before.id);
    const endpoint = await applyVersion(before.id, v);
    await markVersionRunning(before.id, v.version, endpoint);
    recordAudit({
      at: Date.now(),
      ...audit,
      resource: `${before.id}@v${v.version}`,
      scopeLabel: before.ownerScopeId,
    });
    return v;
  };

  const getApp = async (idOrName: string) =>
    (await deps.deployStore.get(idOrName)) ?? (await deps.deployStore.getByName(idOrName));

  async function withLockedApp<T>(idOrName: string, fn: (d: PublishedApp) => Promise<T>): Promise<T> {
    const found = await getApp(idOrName);
    if (!found) throw new DeployAccessError("not_found", `no such app: ${idOrName}`);
    return withLockedId(found.id, fn);
  }

  function withLockedId<T>(id: string, fn: (d: PublishedApp) => Promise<T>): Promise<T> {
    return withDeployLock(id, async () => {
      const d = await deps.deployStore.get(id);
      if (!d) throw new DeployAccessError("not_found", `unknown app: ${id}`);
      return fn(d);
    });
  }

  async function sourceReaderOf(d: PublishedApp): Promise<AppSourceReader | null> {
    const head = await liveEdits.savedHeadOf(d);
    if (!head) return null;
    const trees = new Map<string, Promise<AppSource["tree"]>>();
    return {
      commit: head.commit,
      async source(paths, commit = head.commit) {
        const tree = trees.get(commit) ?? deps.deployStore.commitTreeOf(d.id, commit);
        trees.set(commit, tree);
        return sourceOf(d.id, { commit, tree: await tree }, paths);
      },
    };
  }

  const sourceOf = async (
    id: string,
    saved: Pick<AppSource, "commit" | "tree">,
    paths: string[] = [],
  ): Promise<AppSource> => ({
    commit: saved.commit,
    tree: saved.tree.map(({ path, sha, size }) => ({ path, sha, size })),
    files: (
      await deps.deployStore.filesIn(
        id,
        saved.tree.filter((f) => paths.includes(f.path)),
      )
    ).map((f) => ({ path: f.path, data: bytes(f.data) })),
  });

  const liveEndpoint = async (d: PublishedApp): Promise<DeployEndpoint | null> => {
    if (!deps.provider.resolveEndpoint || d.endpoint == null) return d.endpoint;
    const version = currentVersionOf(d);
    if (!version) return d.endpoint;
    const resolved = await deps.provider.resolveEndpoint(d, version);
    if (resolved) {
      if (!endpointsEqual(resolved, d.endpoint)) await deps.deployStore.setEndpoint(d.id, resolved);
      return resolved;
    }
    return withDeployLock(d.id, async () => {
      const cur = await deps.deployStore.get(d.id);
      if (cur?.status !== "running") return null;
      const v = currentVersionOf(cur) ?? version;
      const again = await deps.provider.resolveEndpoint!(cur, v);
      if (again) {
        if (!endpointsEqual(again, cur.endpoint)) await deps.deployStore.setEndpoint(cur.id, again);
        return again;
      }
      const placed = (await liveEdits.runningVersion(cur)) ?? v;
      const fresh = await applyVersion(cur.id, placed);
      await markVersionRunning(cur.id, v.version, fresh, placed.commit);
      return fresh;
    });
  };

  const rotateApp = (id: string): Promise<void> =>
    withDeployLock(id, async () => {
      const cur = await deps.deployStore.get(id);
      if (!cur || cur.status !== "running" || !(await deps.provider.rotationDue?.(cur))) return;
      const v = currentVersionOf(cur);
      if (!v) return;
      const placed = (await liveEdits.runningVersion(cur)) ?? v;
      const endpoint = await applyVersion(cur.id, placed);
      await markVersionRunning(cur.id, v.version, endpoint, placed.commit);
      await deps.provider.park?.(cur).catch((e) => swallow("deploy: park rotated app", e));
    });

  const appRef = (id: string): string => encodeRef(deployRef(id));
  const grantsOn = (tenant: Tenant, d: PublishedApp): Promise<Grant[]> =>
    deps.acl.grantsFor(tenant, d.ownerScopeId, appRef(d.id));

  async function reachAllowed(d: PublishedApp, principalId: string): Promise<boolean> {
    if (!principalId) return false;
    const reaches = async (scope: ScopeId): Promise<boolean> => {
      if (deps.canReadScope) return deps.canReadScope(principalId, scope);
      const { kind, ref } = parseScopeId(scope);
      return kind === "org" || (kind === "personal" && samePerson(ref, principalId));
    };
    if (await reaches(d.ownerScopeId)) return true;
    for (const g of await grantsOn(ambientTenant(), d)) {
      if ((g.permission === "read" || g.permission === "write") && (await reaches(g.granteeScopeId))) return true;
    }
    return false;
  }

  async function canWriteAnyScope(callerId: string, scopes: ScopeId[], actingScopeId?: ScopeId): Promise<boolean> {
    if (!scopes.length) return false;
    if (deps.canWriteAnyScope) return deps.canWriteAnyScope(callerId, scopes);
    return scopes.some((scope) => scope === personalScope(callerId) || scope === actingScopeId);
  }

  async function managesHome(d: PublishedApp, callerId: string, actingScopeId?: ScopeId): Promise<boolean> {
    if (d.ownerScopeId === personalScope(callerId)) return true;
    if (deps.managesArtifactHome && (await deps.managesArtifactHome(d.ownerScopeId, d.createdBy, callerId)))
      return true;
    if (
      isManageableCreationScope(d.createdInScope) &&
      (await canWriteAnyScope(callerId, [d.createdInScope!], actingScopeId))
    )
      return true;
    return false;
  }

  async function canManage(
    d: PublishedApp,
    caller: Pick<CapabilityClaims, "actorId" | "botActor">,
    actingScopeId?: ScopeId,
  ): Promise<boolean> {
    if (!(await personOrOwningBot(caller, async () => samePerson(d.createdBy, caller.actorId), d))) return false;
    if (await managesHome(d, caller.actorId, actingScopeId)) return true;
    const scopes = (await grantsOn(ambientTenant(), d))
      .filter((g) => g.permission === "write")
      .map((g) => g.granteeScopeId);
    if (await canWriteAnyScope(caller.actorId, scopes, actingScopeId)) return true;
    return asOrgAdmin(deps, caller);
  }

  async function isAppOwner(d: PublishedApp, actor: AppActor): Promise<boolean> {
    const caller = { actorId: actor.createdBy, botActor: actor.botActor };
    return (
      d.ownerScopeId === scopeId("personal", actor.createdBy) &&
      (await personOrOwningBot(caller, async () => samePerson(d.createdBy, actor.createdBy), d))
    );
  }

  function publicLinkBlocker(d: PublishedApp): DeployAccessError | null {
    if (deps.publicLinksAvailable === false)
      return new DeployAccessError("public_links_unavailable", PUBLIC_LINKS_UNAVAILABLE);
    if (d.connectors)
      return new DeployAccessError("forbidden", "an app that borrows connectors cannot be public; withdraw them first");
    return null;
  }

  async function redeployLocked(before: PublishedApp, input: RedeployInput): Promise<PublishedAppWithLiveEdit> {
    const { id } = before;
    const current = currentVersionOf(before);
    assertAppSize(fileSizes(input.files), deps.provider.profile.maxAppBytes);
    const change = await prepareVersion(before, input.actor, input, true);
    const inherited = input.env ?? current?.env;
    const env = input.stampEnv ? { ...inherited, ...input.stampEnv } : inherited;
    if (
      current &&
      input.entrypoint === current.entrypoint &&
      input.homeFiles === undefined &&
      (input.alwaysOn === undefined || input.alwaysOn === !!before.alwaysOn) &&
      envKey(env) === envKey(current.env)
    ) {
      const liveEdit = await liveEdits.save(before, input.actor ?? before.createdBy, { files: input.files }, change);
      if (liveEdit) return { ...(await deps.deployStore.get(id))!, liveEdit };
    }
    await change.beforeApply();
    await deps.deployStore.deleteDraft(id);
    const snapshotDir = await snapshotFiles(deps.deployDir, input.files);
    let homeDir = input.homeFiles === undefined ? current?.homeDir : undefined;
    if (input.homeFiles?.length) homeDir = await snapshotFiles(deps.deployDir, input.homeFiles);
    const v = await deps.deployStore.addVersion(id, {
      botActor: change.botActor,
      entrypoint: input.entrypoint,
      snapshotDir,
      files: input.files,
      ...(homeDir ? { homeDir } : {}),
      ...(env ? { env } : {}),
    });
    const endpoint = await applyVersion(id, v, input.alwaysOn);
    await markVersionRunning(id, v.version, endpoint);
    recordAudit({
      at: Date.now(),
      principalId: before.createdBy,
      action: "deploy_version",
      resource: `${id}@v${v.version}`,
      scopeLabel: before.ownerScopeId,
    });
    return (await deps.deployStore.get(id))!;
  }

  function rollbackTarget(d: PublishedApp, version: number) {
    const target = d.versions.find((v) => v.version === version);
    if (!target) throw new Error(`no such version ${version}`);
    return target;
  }

  async function rollbackLocked(
    d: PublishedApp,
    target: AppVersion,
    actor?: string,
    change: AppChange & { alwaysOn?: boolean } = {},
  ) {
    const { id } = d;
    const { version } = target;
    const { alwaysOn } = change;
    const { botActor, beforeApply } = await prepareVersion(d, actor, change, false, target);
    await beforeApply();
    await deps.deployStore.deleteDraft(id);
    await deps.deployStore.setCurrentVersion(id, version, botActor);
    const endpoint = await applyVersion(id, target, alwaysOn);
    await markVersionRunning(id, version, endpoint);
    recordAudit({
      at: Date.now(),
      principalId: d.createdBy,
      action: "deploy_rollback",
      resource: `${id}@v${version}`,
      scopeLabel: d.ownerScopeId,
    });
  }

  async function renameLocked(d: PublishedApp, name: string, actor = d.createdBy) {
    validateName(name);
    const clash = await deps.deployStore.getByName(name);
    if (clash && clash.id !== d.id) throw new Error(`app name taken: ${name}`);
    await deps.deployStore.setName(d.id, name);
    recordAudit({
      at: Date.now(),
      principalId: actor,
      action: "deploy_rename",
      resource: d.id,
      scopeLabel: d.ownerScopeId,
    });
    return (await deps.deployStore.get(d.id))!;
  }

  async function alwaysOnLocked(d: PublishedApp, alwaysOn: boolean) {
    if (d.status === "running" && Boolean(d.alwaysOn) !== alwaysOn) await deps.provider.setAlwaysOn?.(d, alwaysOn);
    await deps.deployStore.setAlwaysOn(d.id, alwaysOn);
    recordAudit({
      at: Date.now(),
      principalId: d.createdBy,
      action: "deploy_always_on",
      resource: d.id,
      scopeLabel: d.ownerScopeId,
    });
    return (await deps.deployStore.get(d.id))!;
  }

  async function settingsLocked(
    d: PublishedApp,
    { embedAncestors, thumbnail }: Pick<DeployOrUpdateInput, "embedAncestors" | "thumbnail">,
    actor = d.createdBy,
  ) {
    if (embedAncestors !== undefined) {
      const ancestors = parseEmbedAncestors(embedAncestors);
      if (!ancestors) throw new Error(`embedAncestors must be an ${EMBED_ANCESTORS_HINT}`);
      await deps.deployStore.setEmbedAncestors(d.id, ancestors);
      recordAudit({
        at: Date.now(),
        principalId: d.createdBy,
        action: "deploy_embed_ancestors",
        resource: d.id,
        scopeLabel: d.ownerScopeId,
      });
    }
    if (thumbnail !== undefined) {
      validateThumbnail(thumbnail);
      await deps.deployStore.setThumbnail(d.id, thumbnail, Date.now());
      recordAudit({
        at: Date.now(),
        principalId: actor,
        action: "deploy_thumbnail",
        resource: d.id,
        scopeLabel: d.ownerScopeId,
      });
    }
    return (await deps.deployStore.get(d.id))!;
  }

  async function deploy(input: DeployInput, embedAncestors?: string[]) {
    if (input.name !== undefined) {
      validateName(input.name);
      if (await deps.deployStore.getByName(input.name)) throw new Error(`app name taken: ${input.name}`);
    }
    if (input.thumbnail !== undefined) validateThumbnail(input.thumbnail);
    const id = randomUUID();
    if (input.name === undefined) assertAppLabelFits(id);
    assertAppSize(fileSizes(input.files), deps.provider.profile.maxAppBytes);
    const snapshotDir = await snapshotFiles(deps.deployDir, input.files);
    const homeDir = input.homeFiles?.length ? await snapshotFiles(deps.deployDir, input.homeFiles) : undefined;
    const env = input.stampEnv ? { ...input.env, ...input.stampEnv } : input.env;
    if (input.createdInScope && parseScopeId(input.createdInScope).kind === "channel") {
      await deps.acl.grant(ambientTenant(), {
        ownerScopeId: input.ownerScopeId,
        ref: appRef(id),
        granteeScopeId: input.createdInScope,
        permission: "read",
        grantedBy: input.createdBy,
      });
    }
    return withDeployLock(id, async () => {
      const d = await deps.deployStore.create({
        id,
        ownerScopeId: input.ownerScopeId,
        createdBy: input.createdBy,
        botActor: input.botActor,
        entrypoint: input.entrypoint,
        snapshotDir,
        files: input.files,
        ...(homeDir ? { homeDir } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.createdInScope !== undefined ? { createdInScope: input.createdInScope } : {}),
        ...(env ? { env } : {}),
        ...(input.alwaysOn !== undefined ? { alwaysOn: input.alwaysOn } : {}),
        ...(input.seed ? { seed: input.seed } : {}),
        ...(input.seedHash ? { seedHash: input.seedHash } : {}),
      });
      if (input.thumbnail !== undefined || embedAncestors !== undefined)
        await settingsLocked(d, {
          ...(input.thumbnail !== undefined ? { thumbnail: input.thumbnail } : {}),
          ...(embedAncestors ? { embedAncestors } : {}),
        });
      const endpoint = await applyVersion(d.id, d.versions[0]!);
      await markVersionRunning(d.id, d.versions[0]!.version, endpoint);
      recordAudit({
        at: Date.now(),
        principalId: input.createdBy,
        action: "deploy",
        resource: d.id,
        scopeLabel: input.ownerScopeId,
      });
      return (await deps.deployStore.get(d.id))!;
    });
  }

  return {
    appUrl: (d) => appUrlOf(d, { sharedWebUrl: deps.publicWebUrl, appsDomain: deps.deployAppsDomain }),
    providerProfile: deps.provider.profile,
    assertShareAllowed,
    deploy,
    redeploy: (id, input) => withLockedId(id, (d) => redeployLocked(d, input)),

    getApp,
    seededApp: (createdBy, seed) => deps.deployStore.findSeeded(createdBy, seed),
    setAppSeedHash: (id, seedHash) => deps.deployStore.setSeedHash(id, seedHash),

    listOwnedAppsInScope: deps.deployStore.listOwnedAppsInScope,
    listApps() {
      return deps.deployStore.list();
    },

    rollbackApp: (id, version, options) =>
      withLockedId(id, (d) => rollbackLocked(d, rollbackTarget(d, version), options?.actor, options)),

    async archiveApp(id) {
      return withDeployLock(id, async () => {
        const d = await deps.deployStore.get(id);
        if (!d) return;
        await deps.provider.destroy(d);
        await deps.deployStore.setStatus(id, "archived");
        await deps.deployStore.setEndpoint(id, null);
      });
    },

    async restoreApp(id, actorId) {
      return withDeployLock(id, async () => {
        const d = await deps.deployStore.get(id);
        if (!d) throw new Error(`unknown app: ${id}`);
        if (d.status === "running") return d;
        if (d.status !== "archived") throw new Error(`app is not archived: ${id}`);
        const version = currentVersionOf(d);
        if (!version) throw new Error(`no such version ${d.currentVersion}`);
        try {
          const placed = (await liveEdits.runningVersion(d)) ?? version;
          const endpoint = await applyVersion(id, placed);
          await markVersionRunning(id, version.version, endpoint, placed.commit);
        } catch (error) {
          await deps.provider
            .destroy(d)
            .catch((cleanupError) => swallow("deploy restore runtime cleanup", cleanupError));
          await deps.deployStore
            .setStatus(id, "archived")
            .catch((cleanupError) => swallow("deploy restore status cleanup", cleanupError));
          await deps.deployStore
            .setEndpoint(id, null)
            .catch((cleanupError) => swallow("deploy restore endpoint cleanup", cleanupError));
          throw error;
        }
        recordAudit({
          at: Date.now(),
          principalId: actorId ?? d.createdBy,
          action: "deploy_restore",
          resource: `${id}@v${version.version}`,
          scopeLabel: d.ownerScopeId,
        });
        return (await deps.deployStore.get(id))!;
      });
    },

    renameApp: (id, name) => withLockedId(id, (d) => renameLocked(d, name)),

    async setAppDisplayName(id, displayName) {
      return withDeployLock(id, async () => {
        if (displayName) validateDisplayName(displayName);
        const d = await deps.deployStore.get(id);
        if (!d) throw new Error(`unknown app: ${id}`);
        await deps.deployStore.setDisplayName(id, displayName || undefined);
        recordAudit({
          at: Date.now(),
          principalId: d.createdBy,
          action: "deploy_display_name",
          resource: id,
          scopeLabel: d.ownerScopeId,
        });
        return (await deps.deployStore.get(id))!;
      });
    },

    async setAppIcon(id, icon, actorId) {
      await deps.deployStore.setIcon(id, icon ?? undefined);
      const d = await deps.deployStore.get(id);
      if (!d) throw new Error(`unknown app: ${id}`);
      recordAudit({
        at: Date.now(),
        principalId: actorId ?? d.createdBy,
        action: "deploy_icon",
        resource: id,
        scopeLabel: d.ownerScopeId,
      });
      return d;
    },

    setAppAlwaysOn: (id, alwaysOn) => withLockedId(id, (d) => alwaysOnLocked(d, alwaysOn)),
    setAppEmbedAncestors: (id, embedAncestors) => withLockedId(id, (d) => settingsLocked(d, { embedAncestors })),
    appThumbnail: (id) => deps.deployStore.thumbnailOf(id),
    setAppThumbnail: (id, thumbnail, actor) => withLockedId(id, (d) => settingsLocked(d, { thumbnail }, actor)),

    async setAppConnectors(idOrName, connectors, actor) {
      return withLockedApp(idOrName, async (d) => {
        if (actor.botActor || !samePerson(d.createdBy, actor.createdBy))
          throw new DeployAccessError(
            "forbidden",
            `only the person who published "${d.name ?? d.id}" can lend it their connectors`,
          );
        const hosts = [...new Set(connectors.map((host) => host.toLowerCase()))].sort();
        const unknown = hosts.filter((host) => !CONNECTOR_HOSTS.includes(host));
        if (unknown.length)
          throw new DeployAccessError("unknown_connector", `not a connected-app host: ${unknown.join(", ")}`);
        if (hosts.length && needsPublisherVersion(d))
          throw new DeployAccessError(
            "forbidden",
            currentVersionOf(d)?.botActor
              ? "the publisher must publish a new version before lending connectors"
              : "wait until the publisher's version is running before lending connectors",
          );
        if (hosts.length && d.public)
          throw new DeployAccessError("forbidden", "a public app cannot borrow connectors; make it restricted first");
        if (hosts.length && !inPublisherLibrary(d))
          throw new DeployAccessError(
            "forbidden",
            "an app outside its publisher's own library cannot borrow connectors; move it back there first",
          );
        const lend = `Lend app ${d.name ?? d.id} your connected apps: ${hosts.join(", ")}`;
        if (hosts.length && !(await actor.signOff(lend))) return d;
        await deps.deployStore.setConnectors(d.id, hosts.length ? hosts : undefined);
        recordAudit({
          at: Date.now(),
          principalId: actor.createdBy,
          action: "deploy_connectors",
          resource: appRef(d.id),
          scopeLabel: d.ownerScopeId,
          detail: hosts.join(",") || "(none)",
        });
        return (await deps.deployStore.get(d.id))!;
      });
    },

    async canSetAppPublic(idOrName, actor) {
      const d = await getApp(idOrName);
      if (!d || !(await isAppOwner(d, actor))) return false;
      return d.public === true || publicLinkBlocker(d) === null;
    },

    async setAppPublic(idOrName, isPublic, actor) {
      return withLockedApp(idOrName, async (d) => {
        if (!(await isAppOwner(d, actor)))
          throw new DeployAccessError("forbidden", `only the owner can make "${d.name ?? d.id}" public or private`);
        if (isPublic && !(await externalSharingAllowed(d.ownerScopeId)))
          throw new DeployAccessError("external_sharing_disabled", EXTERNAL_APP_SHARING_OFF);
        const blocker = isPublic ? publicLinkBlocker(d) : null;
        if (blocker) throw blocker;
        if (isPublic && !(await actor.signOff(`Make app ${d.name ?? d.id} public`))) return d;
        await deps.deployStore.setPublic(d.id, isPublic);
        recordAudit({
          at: Date.now(),
          principalId: actor.createdBy,
          action: isPublic ? "deploy_public_enable" : "deploy_public_disable",
          resource: appRef(d.id),
          scopeLabel: d.ownerScopeId,
        });
        return (await deps.deployStore.get(d.id))!;
      });
    },

    async maintainApps() {
      const result = await leaderLease.hold("deployments:keep-warm", async () => {
        let maintained = 0;
        await eachRunning(async (listed) => {
          try {
            const rotate = await deps.provider.rotationDue?.(listed);
            const cur = rotate || listed.alwaysOn ? await deps.deployStore.get(listed.id) : null;
            if (cur?.status !== "running") return;
            if (rotate) await rotateApp(cur.id);
            if (rotate || (cur.alwaysOn && (await liveEndpoint(cur)))) maintained++;
          } catch (e) {
            console.error("%s", `[deploy] maintenance failed for ${listed.id}:`, errMessage(e));
          }
        });
        return maintained;
      });
      return result ?? 0;
    },

    publishDueLiveEdits: () => liveEdits.publishDue(),

    async liveEditOf(idOrName) {
      if (!deps.provider.liveEdit) return null;
      const d = await getApp(idOrName);
      return d ? { draft: await deps.deployStore.draftOf(d.id) } : null;
    },

    async reachApp(idOrName, principalId, opts = {}): Promise<Reach> {
      const d = await getApp(idOrName);
      if (!d || d.status !== "running" || d.endpoint == null) return { status: "not_found" };
      if (!opts.bypassAcl && !(await reachAllowed(d, principalId))) return { status: "denied" };
      const endpoint = await liveEndpoint(d);
      if (!endpoint) return { status: "not_found" };
      await deps.deployStore.touch(d.id, Date.now()).catch((e) => swallow("deploy reach touch", e));
      return { status: "ok", id: d.id, endpoint };
    },

    async appLogs(idOrName, opts): Promise<string | null> {
      if (!deps.provider.logs) return null;
      const d = await getApp(idOrName);
      if (!d || d.status !== "running") return null;
      return deps.provider.logs(d, opts);
    },

    async gitRepoPath(idOrName) {
      const d = await getApp(idOrName);
      return d ? await deps.deployStore.repoUrl(d.id) : null;
    },

    async pushGit(id, runReceivePack, actor, change = {}) {
      return withLockedId(id, async (before) => {
        await assertAppActor(before, actor, change);
        const previous = await deps.deployStore.refOf(id, deployCurrentGitRef);
        const { result, ok } = await runReceivePack();
        if (!ok) return result;
        try {
          const pushed = await deps.deployStore.refOf(id, deployCurrentGitRef);
          if (!pushed || pushed === previous || pushed === (await liveEdits.savedHeadOf(before))?.commit) return result;
          const tree = await deps.deployStore.commitTreeOf(id, pushed);
          assertAppSize(
            tree.map((f) => f.size),
            deps.provider.profile.maxAppBytes,
          );
          const version = await prepareVersion(before, actor, change);
          if (await liveEdits.save(before, actor ?? before.createdBy, { commit: pushed }, version)) return result;
          await publishCommit(before, pushed, { principalId: before.createdBy, action: "deploy_git_push" }, version);
        } catch (e) {
          reportFailure("deploy: register pushed version", e, `deployment=${id}`);
          recordAudit({
            at: Date.now(),
            principalId: "system",
            action: "deploy_git_push_failed",
            resource: id,
            scopeLabel: before.ownerScopeId,
            status: "error",
          });
        }
        return result;
      });
    },

    async source(idOrName, paths, commit) {
      const d = await getApp(idOrName);
      const reader = d ? await sourceReaderOf(d) : null;
      return reader ? reader.source(paths, commit) : null;
    },

    async sourceReader(idOrName, caller, actingScopeId) {
      const d = await getApp(idOrName);
      return d && (await canManage(d, caller, actingScopeId)) ? sourceReaderOf(d) : null;
    },

    async editSource(idOrName, actor, edit, authority = {}) {
      return withLockedApp(idOrName, async (before) => {
        await assertAppActor(before, actor, authority);
        const saved = await liveEdits.savedOf(before);
        if (!saved) throw new Error(`${idOrName} has no saved source; publish it again first`);
        const wanted = await edit((paths) => sourceOf(before.id, saved, paths));
        const written = wanted.files.map((f) => ({ path: normalizeRelPath(f.path), data: bytes(f.data) }));
        const change = await liveEdits.changeOf(before.id, saved, {
          written,
          deletedPaths: wanted.deletedPaths.map(normalizeRelPath),
        });
        const done = { saved: change.changed, deleted: change.deletedPaths, version: before.currentVersion };
        if (!change.changed.length && !change.deletedPaths.length) return done;
        const touched = new Set([...change.deletedPaths, ...change.changed.map((f) => f.path)]);
        assertAppSize(
          [
            ...saved.tree.filter((f) => !touched.has(f.path)).map((f) => f.size),
            ...written.filter((f) => touched.has(f.path)).map((f) => f.data.byteLength),
          ],
          deps.provider.profile.maxAppBytes,
        );
        const version = await prepareVersion(before, actor, authority);
        const liveEdit = await liveEdits.save(before, actor, change, version);
        if (liveEdit) return { ...done, liveEdit };
        const commit = await change.next.commit();
        const published = await publishCommit(
          before,
          commit,
          { principalId: actor, action: "deploy_version" },
          version,
        );
        return { ...done, version: published?.version ?? before.currentVersion };
      });
    },

    async reapIdleApps(ttlMs, now = Date.now()) {
      const result = await leaderLease.hold("deployments:reaper", async () => {
        if (deps.provider.profile.managedScaleToZero) return 0;
        let stopped = 0;
        await eachRunning(async ({ id, alwaysOn, lastAccessAt, versions }) => {
          if (alwaysOn || now - (lastAccessAt ?? versions.at(-1)?.createdAt ?? 0) < ttlMs) return;
          await withDeployLock(id, async () => {
            const cur = await deps.deployStore.get(id);
            if (!cur || cur.status !== "running" || cur.alwaysOn) return;
            await deps.provider.destroy(cur);
            await deps.deployStore.setStatus(id, "stopped");
            await deps.deployStore.setEndpoint(id, null);
            stopped++;
          });
        });
        return stopped;
      });
      return result ?? 0;
    },

    async deployOrUpdate(input) {
      const { ownerScopeId, createdBy } = input;
      const caller = { actorId: createdBy, botActor: input.botActor };
      if (input.embedAncestors !== undefined && !parseEmbedAncestors(input.embedAncestors))
        throw new Error(`embedAncestors must be an ${EMBED_ANCESTORS_HINT}`);
      if (input.thumbnail !== undefined) validateThumbnail(input.thumbnail);
      const { name, renameFrom, rollbackTo, expected, files = [] } = input;
      if (renameFrom !== undefined && name === undefined) throw new Error("rename requires a target name");
      if (rollbackTo !== undefined && name === undefined) throw new Error("rollback requires the app name");
      const target = renameFrom ?? name;
      const existing = target !== undefined ? await deps.deployStore.getByName(target) : null;
      if (existing) {
        return withLockedId(existing.id, async (app) => {
          if (app.name !== target) throw new Error(`app name changed: ${target}`);
          if (renameFrom !== undefined || rollbackTo !== undefined) {
            if (!(await canManage(app, caller, input.createdInScope)))
              throw new Error(`not authorized to manage app: ${target}`);
          } else {
            if (app.ownerScopeId !== ownerScopeId && !(await canManage(app, caller, input.createdInScope)))
              throw new Error(`app name taken: ${target}`);
            await assertAppActor(app, createdBy, input);
          }
          if (!expected)
            throw new Error(
              "Updating an existing app requires expected {id, version, draftCommit?} from the original GET /v1/apps/:id.",
            );
          if (
            app.id !== expected.id ||
            app.currentVersion !== expected.version ||
            (await deps.deployStore.draftOf(app.id))?.commit !== expected.draftCommit
          )
            throw new Error(`App ${target} or its saved edits changed. Check the changes before publishing.`);
          const renameOnly = renameFrom !== undefined && !files.length;
          const rollback =
            renameFrom === undefined && rollbackTo !== undefined ? rollbackTarget(app, rollbackTo) : undefined;
          const entrypoint = renameOnly || rollback ? undefined : requiredEntrypoint(input.entrypoint, app);
          let current = renameFrom === undefined ? app : await renameLocked(app, name!, createdBy);
          if (input.embedAncestors !== undefined || input.thumbnail !== undefined)
            current = await settingsLocked(current, input, createdBy);
          if (renameOnly) return input.alwaysOn === undefined ? current : alwaysOnLocked(current, input.alwaysOn);
          if (rollback) {
            await rollbackLocked(current, rollback, createdBy, input);
            return (await deps.deployStore.get(app.id))!;
          }
          return redeployLocked(current, {
            actor: createdBy,
            botActor: input.botActor,
            publisherAuthority: input.publisherAuthority,
            entrypoint: entrypoint!,
            files,
            ...(input.alwaysOn !== undefined ? { alwaysOn: input.alwaysOn } : {}),
            ...(input.homeFiles ? { homeFiles: input.homeFiles } : {}),
            ...(input.env ? { env: input.env } : {}),
            ...(input.stampEnv ? { stampEnv: input.stampEnv } : {}),
          });
        });
      }
      if (expected != null || renameFrom !== undefined || rollbackTo !== undefined)
        throw new Error(`no app named: ${target}`);
      return deploy(
        {
          ownerScopeId,
          createdBy,
          botActor: input.botActor,
          entrypoint: requiredEntrypoint(input.entrypoint, null),
          files,
          ...(input.homeFiles ? { homeFiles: input.homeFiles } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.createdInScope !== undefined ? { createdInScope: input.createdInScope } : {}),
          ...(input.env ? { env: input.env } : {}),
          ...(input.stampEnv ? { stampEnv: input.stampEnv } : {}),
          ...(input.alwaysOn !== undefined ? { alwaysOn: input.alwaysOn } : {}),
          ...(input.thumbnail !== undefined ? { thumbnail: input.thumbnail } : {}),
        },
        input.embedAncestors,
      );
    },

    async canManageApp(idOrName, caller, actingScopeId) {
      const d = await getApp(idOrName);
      if (!d) return false;
      return canManage(d, caller, actingScopeId);
    },

    async appGrantees(idOrName) {
      const d = await getApp(idOrName);
      if (!d) return [];
      return (await grantsOn(ambientTenant(), d)).map((g) => ({ scope: g.granteeScopeId, permission: g.permission }));
    },

    async shareApp(idOrName, grantee, permission, actor, opts) {
      const d = await getApp(idOrName);
      if (!d) throw new DeployAccessError("not_found", `no such app: ${idOrName}`);
      await assertAppActor(d, actor.createdBy, actor);
      grantee = await appShareScope(grantee, permission, deps.canManageEmail);
      await assertShareAllowed(d, grantee, permission, actor.createdBy);
      const ref = appRef(d.id);
      const tenant = ambientTenant();
      await deps.acl.revoke(tenant, d.ownerScopeId, ref, grantee);
      if (permission === null) {
        deps.auditLog.record(tenant, {
          at: Date.now(),
          principalId: actor.createdBy,
          action: "deploy_unshare",
          resource: ref,
          scopeLabel: grantee,
        });
      } else {
        await deps.acl.grant(tenant, {
          ownerScopeId: d.ownerScopeId,
          ref,
          granteeScopeId: grantee,
          permission,
          grantedBy: actor.createdBy,
        });
        deps.auditLog.record(tenant, {
          at: Date.now(),
          principalId: actor.createdBy,
          action: "deploy_share",
          resource: ref,
          scopeLabel: grantee,
        });
      }
      if (opts?.notify !== false) await notifyAppShared(deps, d, grantee, permission, actor.createdBy);
      return (await grantsOn(tenant, d)).map((g) => ({ scope: g.granteeScopeId, permission: g.permission }));
    },

    async transferAppOwner(idOrName, toScope, actor) {
      return withLockedApp(idOrName, async (d) => {
        if (
          !(await managesHome(d, actor.callerId, actor.actingScopeId)) &&
          !(await asOrgAdmin(deps, { actorId: actor.callerId }))
        ) {
          throw new DeployAccessError("forbidden", `only the owner can transfer "${d.name ?? d.id}"`);
        }
        const { disclosure, grantDisposition } = appTransferPolicy(d, toScope);
        if (disclosure.previousOwner === "unchanged") return d;
        if (disclosure.withdrawPublisherConnectorsIfLent)
          await withdrawLoan(d, actor.callerId, "withdrawn: the app moved out of its publisher's library");
        const ref = appRef(d.id);
        const fromScope = d.ownerScopeId;
        const tenant = ambientTenant();
        const prior = await grantsOn(tenant, d);
        const newOwnerId = parseScopeId(toScope).kind === "personal" ? parseScopeId(toScope).ref! : actor.callerId;
        for (const g of prior) {
          if (grantDisposition(g) !== "retained") continue;
          await deps.acl.grant(tenant, { ...g, ownerScopeId: toScope, grantedBy: newOwnerId });
        }
        await deps.acl.grant(tenant, {
          ownerScopeId: toScope,
          ref,
          granteeScopeId: fromScope,
          permission: disclosure.previousOwner,
          grantedBy: newOwnerId,
        });
        const clearedPublic = isPublicApp(d) && disclosure.clearPublicAccessIfSet;
        await deps.deployStore.setOwnerScope(d.id, toScope);
        if (clearedPublic) {
          deps.auditLog.record(tenant, {
            at: Date.now(),
            principalId: actor.callerId,
            action: "deploy_public_disable",
            resource: ref,
            scopeLabel: toScope,
            detail: "cleared: the app moved to a non-personal owner",
          });
        }
        for (const g of prior) await deps.acl.revoke(tenant, fromScope, ref, g.granteeScopeId);
        deps.auditLog.record(tenant, {
          at: Date.now(),
          principalId: actor.callerId,
          action: "deploy_transfer",
          resource: ref,
          scopeLabel: toScope,
        });
        return (await deps.deployStore.get(d.id))!;
      });
    },
  };
}

function envKey(env: Record<string, string> | undefined): string {
  return JSON.stringify(Object.entries(env ?? {}).sort(([a], [b]) => a.localeCompare(b)));
}

function endpointsEqual(a: DeployEndpoint, b: DeployEndpoint | null): boolean {
  return b != null && JSON.stringify(a) === JSON.stringify(b);
}

async function snapshotFiles(deployDir: string, files: DeployFile[]): Promise<string> {
  const dir = join(deployDir, randomUUID());
  await mkdir(dir, { recursive: true });
  for (const f of files) {
    const target = resolve(dir, normalizeRelPath(f.path));
    const rel = relative(dir, target);
    if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`app file escapes snapshot: ${f.path}`);
    await mkdir(dirname(target), { recursive: true });
    if (typeof f.data === "string") await writeFile(target, f.data, "utf8");
    else await writeFile(target, Buffer.from(f.data));
  }
  return dir;
}
