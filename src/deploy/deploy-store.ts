import { trimTrailingSlashes } from "../util/text.ts";
import { isDnsLabel } from "../../plugins/chassis/src/dns-label.ts";
import { randomUUID } from "node:crypto";
import { parseScopeId, scopeId, type ScopeId } from "../types.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import type { ClaimedRow } from "../tenants/claim.ts";
import { NAME_INDEX } from "./page-views.ts";
import { tenantAppHandle } from "../tenants/settings.ts";
import { APP_HOSTS_KEY, appAddressTakenError, appHostLabel } from "../tenants/app-handle.ts";
import { samePerson } from "../directory/person.ts";
import type { Icon } from "../util/icon.ts";
import {
  createDeployGitStore,
  deployCommitRef,
  deployCurrentGitRef,
  type DeployGitBlobRef,
  type DeployGitInputFile,
  type DeployGitStoreOptions,
  type DeployGitTreeFile,
} from "./deploy-git-store.ts";

export interface AppVersion {
  supersededDraft?: Pick<AppDraft, "commit" | "savedAt">;
  botActor?: true;
  version: number;
  createdAt: number;
  entrypoint: string;
  snapshotDir: string;
  homeDir?: string;
  image?: string;
  commit?: string;
  parentCommit?: string;
  env?: Record<string, string>;
}

export interface DeployEndpoint {
  host: string;
  port: number;
  publicUrl?: string;
  image?: string;
  tls?: boolean;
  httpVersion?: "1.1" | "2";
  proxyHeaders?: Record<string, string>;
  socksProxyPort?: number;
}

export function appSubdomainUrlOf(
  d: { id: string; name?: string },
  appsDomain: string | undefined,
): string | undefined {
  const handle = tenantAppHandle();
  if (!appsDomain || !handle) return undefined;
  const label = appHostLabel(handle, d.name ?? d.id);
  return isDnsLabel(label) ? `https://${label}.${appsDomain.toLowerCase()}/` : undefined;
}

export function appUrlOf(
  d: { id: string; name?: string; endpoint?: DeployEndpoint | null },
  { sharedWebUrl, appsDomain }: { sharedWebUrl: string | undefined; appsDomain: string | undefined },
): string | undefined {
  const path = `/d/${encodeURIComponent(d.name ?? d.id)}/`;
  return (
    appSubdomainUrlOf(d, appsDomain) ??
    publicUrlOf(d.endpoint) ??
    (sharedWebUrl ? `${trimTrailingSlashes(sharedWebUrl)}${path}` : undefined)
  );
}

export function publicUrlOf(endpoint: DeployEndpoint | null | undefined): string | undefined {
  const raw = endpoint?.publicUrl;
  if (!raw) return raw ?? undefined;
  try {
    const u = new URL(raw);
    u.searchParams.delete("access");
    return u.toString();
  } catch {
    return raw;
  }
}

type AppStatus = "running" | "stopped" | "archived";

interface DefaultAudienceSnapshot {
  sourceScopeId: ScopeId;
  granteeScopeIds: ScopeId[];
  snapshotAt: number;
}

export interface PublishedApp {
  id: string;
  ownerScopeId: ScopeId;
  createdBy: string;
  botActor?: true;
  botRollback?: true;
  createdInScope?: ScopeId;
  defaultAudience?: DefaultAudienceSnapshot;
  name?: string;
  displayName?: string;
  icon?: Icon;
  currentVersion: number;
  status: AppStatus;
  endpoint: DeployEndpoint | null;

  alwaysOn?: boolean;
  embedAncestors?: string[];
  thumbnailAt?: number;
  connectors?: string[];
  seed?: string;
  seedHash?: string;
  public?: true;
  lastAccessAt?: number;
  appliedVersion?: number;
  versions: AppVersion[];
}

export function ownsAppInScope(
  app: Pick<PublishedApp, "createdInScope" | "ownerScopeId">,
  actorId: string,
  scope: ScopeId,
) {
  return app.createdInScope === scope && app.ownerScopeId === scopeId("personal", actorId);
}

export function appSummary({
  id,
  name,
  currentVersion,
  status,
}: Pick<PublishedApp, "id" | "name" | "currentVersion" | "status">) {
  return { id, name, currentVersion, status };
}

export function isPersonalOwnerScope(ownerScopeId: ScopeId): boolean {
  const { kind, ref } = parseScopeId(ownerScopeId);
  return kind === "personal" && ref.length > 0;
}

export function isPublicApp(d: Pick<PublishedApp, "ownerScopeId" | "public"> | null | undefined): boolean {
  return d?.public === true && isPersonalOwnerScope(d.ownerScopeId);
}

export function inPublisherLibrary(d: Pick<PublishedApp, "ownerScopeId" | "createdBy">): boolean {
  return d.ownerScopeId === scopeId("personal", d.createdBy);
}

export function needsPublisherVersion(d: PublishedApp): boolean {
  return d.botActor === true && (d.currentVersion !== d.appliedVersion || currentVersionOf(d)?.botActor === true);
}

export function lentConnectors(d: PublishedApp): string[] {
  return !d.public && inPublisherLibrary(d) && !needsPublisherVersion(d) ? (d.connectors ?? []) : [];
}

export interface AppThumbnail {
  html: string;
}

export interface AppDraft {
  deploymentId: string;
  commit: string;
  entrypoint: string;
  hot: boolean;
  savedBy: string;
  savedAt: number;
  publishAt?: number;
  reloads: number;
  failure?: string;
}

function sameDraft(draft: AppDraft, expected: Pick<AppDraft, "commit" | "savedAt">): boolean {
  return draft.commit === expected.commit && draft.savedAt === expected.savedAt;
}

export function activeDraft(d: PublishedApp, draft: AppDraft | null): AppDraft | null {
  const current = currentVersionOf(d);
  if (!current || !draft) return null;
  const replaced = current.supersededDraft;
  return replaced && sameDraft(draft, replaced) ? null : draft;
}

export function currentVersionOf(d: PublishedApp | null): AppVersion | undefined {
  const version = d?.versions.find((v) => v.version === d.currentVersion);
  return d?.botRollback && version ? { ...version, botActor: true } : version;
}

interface VersionInput {
  botActor?: boolean;
  entrypoint: string;
  snapshotDir: string;
  homeDir?: string;
  env?: Record<string, string>;
  files?: DeployGitInputFile[];
}

export interface DeployStore {
  create(
    input: {
      id?: string;
      ownerScopeId: ScopeId;
      createdBy: string;
      name?: string;
      createdInScope?: ScopeId;
      alwaysOn?: boolean;
      seed?: string;
      seedHash?: string;
    } & VersionInput,
  ): Promise<PublishedApp>;
  findSeeded(createdBy: string, seed: string): Promise<PublishedApp | null>;
  setSeedHash(id: string, seedHash: string): Promise<void>;
  addVersion(id: string, input: VersionInput): Promise<AppVersion>;
  addVersionFromCommit(
    id: string,
    commit: string,
    botActor?: boolean,
    draft?: AppDraft | null,
  ): Promise<AppVersion | null>;
  get(id: string): Promise<PublishedApp | null>;
  getByName(name: string): Promise<PublishedApp | null>;
  list(): Promise<PublishedApp[]>;
  listOwnedAppsInScope(actorId: string, scope: ScopeId): Promise<ReturnType<typeof appSummary>[]>;
  claimTenants(): Promise<ClaimedRow[]>;
  setCurrentVersion(id: string, version: number, botActor?: boolean, mode?: "rollback" | "restore"): Promise<void>;
  setVersionImage(id: string, version: number, image: string): Promise<void>;
  setStatus(id: string, status: AppStatus): Promise<void>;
  setEndpoint(id: string, endpoint: DeployEndpoint | null): Promise<void>;
  setName(id: string, name: string): Promise<void>;
  setOwnerScope(id: string, ownerScopeId: ScopeId): Promise<void>;
  setDisplayName(id: string, displayName: string | undefined): Promise<void>;
  setIcon(id: string, icon: Icon | undefined): Promise<void>;
  setAlwaysOn(id: string, alwaysOn: boolean): Promise<void>;
  setEmbedAncestors(id: string, embedAncestors: string[]): Promise<void>;
  setThumbnail(id: string, html: string, at: number): Promise<void>;
  thumbnailOf(id: string): Promise<string | null>;
  setConnectors(id: string, connectors: string[] | undefined): Promise<void>;
  setPublic(id: string, isPublic: boolean): Promise<void>;
  setDefaultAudience(id: string, snapshot: DefaultAudienceSnapshot): Promise<void>;
  setAppliedVersion(id: string, version: number, placedCommit?: string): Promise<void>;
  touch(id: string, at: number): Promise<void>;
  versionOf(id: string, version: number): Promise<AppVersion | null>;
  treeOf(id: string, version: number): Promise<DeployGitTreeFile[] | null>;
  commitTreeOf(id: string, commit: string): Promise<DeployGitTreeFile[]>;
  filesOf(id: string, commit: string, paths?: string[]): Promise<DeployGitInputFile[]>;
  filesIn(id: string, entries: readonly DeployGitBlobRef[]): Promise<DeployGitInputFile[]>;
  bundleOf(id: string, commit: string): Promise<Uint8Array>;
  commitDraft(id: string, files: DeployGitInputFile[], parent: string, deletedPaths?: string[]): Promise<string>;
  keepCommit(id: string, commit: string): Promise<void>;
  draftOf(id: string): Promise<AppDraft | null>;
  putDraft(draft: AppDraft): Promise<void>;
  deleteDraft(id: string, expected?: AppDraft): Promise<void>;
  drafts(): Promise<AppDraft[]>;
  claimDraftTenants(): Promise<ClaimedRow[]>;
  refOf(id: string, ref: string): Promise<string | null>;
  restoreCurrentRef(before: PublishedApp, previous: string | null, registering: boolean): Promise<void>;
  repoUrl(id: string): Promise<string>;
}

export interface DeployStoreBackings {
  deployments: DurableMap<PublishedApp>;
  drafts: DurableMap<AppDraft>;
  thumbnails: DurableMap<AppThumbnail>;
  git?: DeployGitStoreOptions;
  pg: PgPool;
  touchDebounceMs?: number;
}

const versionRef = (version: number): string => `refs/versions/${version}`;
const TOUCH_DEBOUNCE_MS = 60_000;

interface DeployAccess {
  readOne(id: string): Promise<number | null>;
  readAll(): Promise<Map<string, number>>;
  write(id: string, at: number): Promise<boolean>;
  findByName?(name: string): Promise<PublishedApp | null>;
}

function createPgDeployAccess(pg: PgPool): DeployAccess {
  return {
    async readOne(id) {
      const rows = await pg.q("SELECT last_access_at FROM deployment_access WHERE id = $1", [id]);
      return rows.length ? Number(rows[0]!.last_access_at) : null;
    },
    async readAll() {
      const rows = await pg.q("SELECT id, last_access_at FROM deployment_access");
      return new Map(rows.map((row) => [row.id as string, Number(row.last_access_at)]));
    },
    async write(id, at) {
      const res = await pg.query(
        `INSERT INTO deployment_access (id, last_access_at)
         SELECT d.id, $2::bigint FROM deployments d WHERE d.id = $1
         ON CONFLICT (tenant_id, id) DO UPDATE SET last_access_at = GREATEST(deployment_access.last_access_at, EXCLUDED.last_access_at)`,
        [id, at],
      );
      return res.rowCount > 0;
    },
    async findByName(name) {
      const rows = await pg.q("SELECT json FROM deployments WHERE json->>'name' = $1 ORDER BY id LIMIT 1", [name]);
      return rows.length ? (rows[0]!.json as PublishedApp) : null;
    },
  };
}

export function deployTouchDebounceMs(reapTtlMs?: number): number {
  if (!reapTtlMs || reapTtlMs <= 0) return TOUCH_DEBOUNCE_MS;
  return Math.min(TOUCH_DEBOUNCE_MS, Math.floor(reapTtlMs / 4));
}

function conflictOn(e: unknown): string | undefined {
  const err = e as { code?: string; constraint?: string } | null;
  return err?.code === "23505" ? err.constraint : undefined;
}

export function createDeployStore(backing: DeployStoreBackings): DeployStore {
  const backingMap = backing.deployments;
  const git = createDeployGitStore(backing.git);
  const touchDebounceMs = backing.touchDebounceMs ?? TOUCH_DEBOUNCE_MS;
  const access = createPgDeployAccess(backing.pg);
  const lastTouch = new Map<string, number>();

  function withAccess(d: PublishedApp, at: number | null | undefined): PublishedApp {
    return at == null ? d : { ...d, lastAccessAt: at };
  }

  async function writeNamed(name: string | undefined, write: () => Promise<unknown>): Promise<void> {
    try {
      await write();
    } catch (e) {
      const constraint = conflictOn(e);
      if (constraint === NAME_INDEX) throw new Error(`app name taken: ${name}`, { cause: e });
      if (constraint === APP_HOSTS_KEY)
        throw new Error(appAddressTakenError(appHostLabel(tenantAppHandle() ?? "", name ?? "")), { cause: e });
      throw e;
    }
  }

  async function makeVersion(
    appId: string,
    version: number,
    input: VersionInput,
    parentCommit?: string,
  ): Promise<AppVersion> {
    const commit = input.files
      ? await git.commit({
          deploymentId: appId,
          version,
          files: input.files,
          ...(parentCommit ? { parent: parentCommit } : {}),
          message: `deploy v${version}`,
        })
      : undefined;
    return {
      version,
      ...(input.botActor ? { botActor: true } : {}),
      createdAt: Date.now(),
      entrypoint: input.entrypoint,
      snapshotDir: input.snapshotDir,
      ...(input.homeDir ? { homeDir: input.homeDir } : {}),
      ...(input.env ? { env: input.env } : {}),
      ...(commit ? { commit } : {}),
      ...(parentCommit ? { parentCommit } : {}),
    };
  }

  async function updateVersionRef(appId: string, version: AppVersion): Promise<void> {
    if (!version.commit) return;
    await git.setRef(appId, versionRef(version.version), version.commit);
    await git.setRef(appId, deployCommitRef(version.commit), version.commit);
  }

  async function updateAppliedRef(appId: string, commit: string | undefined, persist = true): Promise<void> {
    await git.setRef(appId, deployCurrentGitRef, commit, persist);
  }

  return {
    async create(input) {
      const id = input.id ?? randomUUID();
      const v = await makeVersion(id, 1, input);
      const d: PublishedApp = {
        id,
        ownerScopeId: input.ownerScopeId,
        createdBy: input.createdBy,
        ...(input.botActor ? { botActor: true } : {}),
        ...(input.name ? { name: input.name } : {}),
        ...(input.createdInScope ? { createdInScope: input.createdInScope } : {}),
        ...(input.alwaysOn ? { alwaysOn: true } : {}),
        ...(input.seed ? { seed: input.seed } : {}),
        ...(input.seedHash ? { seedHash: input.seedHash } : {}),
        currentVersion: 1,
        status: "stopped",
        endpoint: null,
        versions: [v],
      };
      await writeNamed(d.name ?? d.id, () => backingMap.put(d.id, d));
      await updateVersionRef(d.id, v);
      return d;
    },
    async addVersion(id, input) {
      const d = await backingMap.get(id);
      if (!d) throw new Error(`unknown app: ${id}`);
      const version = d.versions.length + 1;
      const parentCommit = currentVersionOf(d)?.commit;
      const v = await makeVersion(id, version, input, parentCommit);
      await backingMap.update(id, (cur) => {
        if (cur.versions.length + 1 !== version) throw new Error(`app ${id} gained a version concurrently`);
        cur.versions.push(v);
        delete cur.botRollback;
        cur.currentVersion = version;
        return cur;
      });
      await updateVersionRef(id, v);
      return v;
    },
    async addVersionFromCommit(id, commit, botActor, draft) {
      let v: AppVersion | null = null;
      const d = await backingMap.update(id, (d) => {
        const current = currentVersionOf(d);
        if (current?.commit === commit && (!botActor || current.botActor)) return d;
        const version = d.versions.length + 1;
        v = {
          version,
          ...(draft && draft.commit !== commit
            ? { supersededDraft: { commit: draft.commit, savedAt: draft.savedAt } }
            : {}),
          ...((botActor ?? current?.botActor) ? { botActor: true } : {}),
          createdAt: Date.now(),
          entrypoint: current?.entrypoint ?? "",
          snapshotDir: current?.snapshotDir ?? "/unused",
          ...(current?.homeDir ? { homeDir: current.homeDir } : {}),
          ...(current?.env ? { env: current.env } : {}),
          commit,
          ...(current?.commit ? { parentCommit: current.commit } : {}),
        };
        d.versions.push(v);
        delete d.botRollback;
        d.currentVersion = version;
        return d;
      });
      if (!d) throw new Error(`unknown app: ${id}`);
      if (!v) return null;
      await updateVersionRef(id, v);
      return v;
    },
    async get(id) {
      const d = await backingMap.get(id);
      return d ? withAccess(d, await access.readOne(id)) : null;
    },
    async getByName(name) {
      const d = access.findByName
        ? await access.findByName(name)
        : ((await backingMap.all()).find((x) => x.name === name) ?? null);
      return d ? withAccess(d, await access.readOne(d.id)) : null;
    },
    async findSeeded(createdBy, seed) {
      const mine = await backingMap.select({ where: { field: "createdBy", anyOfFold: [createdBy] } });
      const d = mine.find((x) => x.seed === seed && samePerson(x.createdBy, createdBy));
      return d ? withAccess(d, await access.readOne(d.id)) : null;
    },
    claimTenants() {
      return backingMap.claimTenants();
    },
    async listOwnedAppsInScope(actorId, scope) {
      const apps = await backingMap.select({
        where: {
          field: "createdInScope",
          anyOfFold: [scope],
          and: { field: "ownerScopeId", anyOfFold: [scopeId("personal", actorId)] },
        },
        omit: ["versions"],
      });
      return apps.filter((app) => ownsAppInScope(app, actorId, scope)).map(appSummary);
    },
    async list() {
      const [ds, accessAt] = await Promise.all([backingMap.all(), access.readAll()]);
      return ds.map((d) => withAccess(d, accessAt.get(d.id)));
    },
    async setCurrentVersion(id, version, botActor, mode = "rollback") {
      await backingMap.update(id, (d) => {
        const target = d.versions.find((x) => x.version === version);
        if (!target) throw new Error(`no such version ${version}`);
        if (mode === "rollback" && d.appliedVersion === version) delete d.appliedVersion;
        if (botActor && !target.botActor) d.botRollback = true;
        else delete d.botRollback;
        d.currentVersion = version;
        return d;
      });
    },
    async setVersionImage(id, version, image) {
      await backingMap.update(id, (d) => {
        const v = d.versions.find((x) => x.version === version);
        if (!v) throw new Error(`no such version ${version}`);
        v.image = image;
        return d;
      });
    },
    async setStatus(id, status) {
      await backingMap.merge(id, { status });
    },
    async setEndpoint(id, endpoint) {
      await backingMap.merge(id, { endpoint });
    },
    async setName(id, name) {
      await writeNamed(name, () => backingMap.merge(id, { name }));
    },
    async setOwnerScope(id, ownerScopeId) {
      await backingMap.update(id, (d) => {
        const next: PublishedApp = { ...d, ownerScopeId };
        if (!isPublicApp(d) || !isPersonalOwnerScope(ownerScopeId)) delete next.public;
        return next;
      });
    },
    async setDisplayName(id, displayName) {
      await backingMap.merge(id, { displayName: displayName || undefined });
    },
    async setIcon(id, icon) {
      await backingMap.merge(id, { icon });
    },
    async setAlwaysOn(id, alwaysOn) {
      await backingMap.merge(id, { alwaysOn } as Partial<PublishedApp>);
    },
    async setEmbedAncestors(id, embedAncestors) {
      await backingMap.merge(id, { embedAncestors } as Partial<PublishedApp>);
    },
    async setThumbnail(id, html, at) {
      await backing.thumbnails.put(id, { html });
      await backingMap.merge(id, { thumbnailAt: at });
    },
    async thumbnailOf(id) {
      return (await backing.thumbnails.get(id))?.html ?? null;
    },
    async setSeedHash(id, seedHash) {
      await backingMap.merge(id, { seedHash });
    },
    async setConnectors(id, connectors) {
      await backingMap.merge(id, { connectors });
    },
    async setPublic(id, isPublic) {
      await backingMap.merge(id, { public: isPublic ? true : undefined });
    },
    async setDefaultAudience(id, snapshot) {
      await backingMap.merge(id, { defaultAudience: snapshot });
    },
    async setAppliedVersion(id, version, placedCommit) {
      let commit: string | undefined;
      const d = await backingMap.update(id, (d) => {
        const v = d.versions.find((x) => x.version === version);
        if (!v) throw new Error(`no such version ${version}`);
        commit = v.commit;
        d.appliedVersion = version;
        return d;
      });
      if (d) await updateAppliedRef(id, placedCommit ?? commit);
    },
    async touch(id, at) {
      const prev = lastTouch.get(id);
      if (prev !== undefined && at - prev < touchDebounceMs) return;
      if (await access.write(id, at)) lastTouch.set(id, at);
    },
    async versionOf(id, version) {
      return (await backingMap.get(id))?.versions.find((v) => v.version === version) ?? null;
    },
    async treeOf(id, version) {
      const v = (await backingMap.get(id))?.versions.find((x) => x.version === version);
      return v?.commit ? git.treeOf(id, v.commit) : null;
    },
    commitTreeOf: (id, commit) => git.treeOf(id, commit),
    filesOf: (id, commit, paths) => git.filesOf(id, commit, paths),
    filesIn: (id, entries) => git.filesIn(id, entries),
    bundleOf: (id, commit) => git.bundle(id, commit),
    keepCommit: (id, commit) => git.setRef(id, deployCommitRef(commit), commit),
    commitDraft: (id, files, parent, deletedPaths) =>
      git.commit({
        deploymentId: id,
        version: 0,
        files,
        ...(deletedPaths ? { deletedPaths } : {}),
        parent,
        message: "live edit",
        ref: deployCurrentGitRef,
      }),
    draftOf: (id) => backing.drafts.get(id),
    putDraft: (draft) => backing.drafts.put(draft.deploymentId, draft),
    async deleteDraft(id, expected) {
      if (expected) await backing.drafts.deleteIf(id, (draft) => sameDraft(draft, expected));
      else await backing.drafts.delete(id);
    },
    drafts: () => backing.drafts.all(),
    claimDraftTenants: () => backing.drafts.claimTenants(),
    refOf: (id, ref) => git.refOf(id, ref),
    async restoreCurrentRef(before, previous, registering) {
      const id = before.id;
      const target = registering ? (activeDraft(before, await backing.drafts.get(id))?.commit ?? previous) : previous;
      if ((await git.refOf(id, deployCurrentGitRef)) !== target)
        await updateAppliedRef(id, target ?? undefined, registering);
    },
    repoUrl: (id) => git.repoUrl(id),
  };
}
