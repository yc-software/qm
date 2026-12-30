import { z } from "zod";
import type { PublicationDeps } from "./commit-publication.ts";
import type { LeaderLease } from "../persistence/leader-lease.ts";
import { claimThenBind } from "../tenants/claim.ts";
import { errMessage, reportFailure } from "../util/errors.ts";
import { bytes, gitBlobSha, normalizeRelPath } from "./deploy-fs.ts";
import type { DeployProvider } from "./deploy-provider.ts";
import type { DeployGitTreeFile } from "./deploy-git-store.ts";
import { activeDraft, currentVersionOf, type PublishedApp, type AppDraft, type AppVersion } from "./deploy-store.ts";

export const LIVE_EDIT_PUBLISH_DELAY_MS = 2 * 60_000;

const DEV_INSTALL = "npm install --no-audit --no-fund";
const DEPENDENCY_MANIFESTS = new Set(["package.json", "package-lock.json", "npm-shrinkwrap.json"]);
const devScript = z.object({ scripts: z.object({ dev: z.string().trim().min(1) }) });

export interface LiveEditSaved {
  changed: number;
  hot: boolean;
  first?: boolean;
  publishAt?: number;
  previousFailure?: string;
}

interface LiveEditDeps extends PublicationDeps {
  provider: DeployProvider;
  leaderLease: LeaderLease;
  publishDelayMs?: number;
  withDeployLock<T>(id: string, fn: () => Promise<T>): Promise<T>;
  withAppEnv(d: PublishedApp, version: AppVersion): Promise<AppVersion>;
}

type AppFile = { path: string; data: Uint8Array };
type SavedSource =
  | { files: ReadonlyArray<{ path: string; data: string | Uint8Array }> }
  | { commit: string; tree: DeployGitTreeFile[]; head: Omit<SavedApp, "tree"> | null }
  | { written: readonly AppFile[]; deletedPaths: readonly string[] };

export interface SavedApp {
  storedDraft: AppDraft | null;
  draft: AppDraft | null;
  commit: string;
  tree: DeployGitTreeFile[];
}

interface Snapshot {
  tree: Map<string, string>;
  read(paths: string[]): Promise<AppFile[]>;
  commit(): Promise<string>;
}

interface SourceChange {
  saved: SavedApp;
  next: Snapshot;
  changed: Array<{ path: string; sha: string }>;
  deletedPaths: string[];
}

function devEntrypoint(files: readonly AppFile[]): string | undefined {
  const manifest = files.find((f) => f.path === "package.json");
  if (!manifest) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(manifest.data).toString("utf8"));
  } catch {
    return undefined;
  }
  return devScript.safeParse(parsed).success ? `${DEV_INSTALL} && npm run dev` : undefined;
}

function draftVersion(current: AppVersion, draft: AppDraft): AppVersion {
  return { ...current, commit: draft.commit, entrypoint: draft.entrypoint };
}

export function createLiveEdits(deps: LiveEditDeps) {
  const store = deps.deployStore;
  const publishDelayMs = deps.publishDelayMs ?? LIVE_EDIT_PUBLISH_DELAY_MS;

  async function draftFor(d: PublishedApp) {
    return activeDraft(d, await store.draftOf(d.id));
  }

  async function runningVersion(d: PublishedApp): Promise<AppVersion | undefined> {
    const current = currentVersionOf(d);
    const draft = current && deps.provider.liveEdit ? await draftFor(d) : null;
    return current && draft ? draftVersion(current, draft) : current;
  }

  async function savedHeadOf(d: PublishedApp) {
    const storedDraft = await store.draftOf(d.id);
    const draft = activeDraft(d, storedDraft);
    const commit = draft?.commit ?? currentVersionOf(d)?.commit;
    return commit ? { storedDraft, draft, commit } : null;
  }

  async function savedOf(d: PublishedApp, knownHead?: Omit<SavedApp, "tree"> | null): Promise<SavedApp | null> {
    const head = knownHead === undefined ? await savedHeadOf(d) : knownHead;
    return head ? { ...head, tree: await store.commitTreeOf(d.id, head.commit) } : null;
  }

  async function snapshotOf(id: string, source: SavedSource, saved: SavedApp): Promise<Snapshot> {
    if ("written" in source) {
      const { written, deletedPaths } = source;
      const tree = new Map(saved.tree.map((f) => [f.path, f.sha]));
      for (const f of written) tree.set(f.path, gitBlobSha(f.data));
      for (const path of deletedPaths) tree.delete(path);
      return {
        tree,
        read: async (paths) => {
          const kept = saved.tree.filter((f) => paths.includes(f.path) && !written.some((w) => w.path === f.path));
          return [
            ...written.filter((f) => paths.includes(f.path)),
            ...(await store.filesIn(id, kept)).map((f) => ({ ...f, data: bytes(f.data) })),
          ];
        },
        commit: () => store.commitDraft(id, [...written], saved.commit, [...deletedPaths]),
      };
    }
    if ("commit" in source) {
      const tree = new Map(source.tree.map((f) => [f.path, f.sha]));
      return {
        tree,
        read: async (paths) =>
          (await store.filesOf(id, source.commit, paths)).map((f) => ({ ...f, data: bytes(f.data) })),
        commit: async () => {
          await store.keepCommit(id, source.commit);
          return source.commit;
        },
      };
    }
    const files = source.files.map((f) => ({ path: normalizeRelPath(f.path), data: bytes(f.data) }));
    return {
      tree: new Map(files.map((f) => [f.path, gitBlobSha(f.data)])),
      read: async (paths) => files.filter((f) => paths.includes(f.path)),
      commit: () => store.commitDraft(id, files, saved.commit),
    };
  }

  async function changeOf(id: string, saved: SavedApp, source: SavedSource): Promise<SourceChange> {
    const next = await snapshotOf(id, source, saved);
    const known = new Map(saved.tree.map((f) => [f.path, f.sha]));
    return {
      saved,
      next,
      changed: [...next.tree].filter(([path, sha]) => known.get(path) !== sha).map(([path, sha]) => ({ path, sha })),
      deletedPaths: [...known.keys()].filter((path) => !next.tree.has(path)),
    };
  }

  async function save(
    before: PublishedApp,
    actor: string,
    source: SavedSource | SourceChange,
    { botActor, beforeApply }: { botActor: boolean; beforeApply: () => Promise<void> },
  ): Promise<LiveEditSaved | null> {
    const current = currentVersionOf(before);
    const liveEdit = deps.provider.liveEdit;
    if (
      !liveEdit ||
      before.status !== "running" ||
      before.currentVersion !== before.appliedVersion ||
      !current?.commit ||
      botActor !== !!current.botActor
    )
      return null;
    const base = "next" in source ? source.saved : await savedOf(before, "head" in source ? source.head : undefined);
    if (!base || (base.draft?.failure && base.draft.publishAt !== undefined)) return null;
    const change = "next" in source ? source : await changeOf(before.id, base, source);
    const { next, deletedPaths } = change;
    const { draft } = base;
    const changedPaths = change.changed.map((f) => f.path);
    if (!changedPaths.length && !deletedPaths.length)
      return {
        changed: 0,
        hot: draft?.hot ?? false,
        ...(draft?.publishAt !== undefined ? { publishAt: draft.publishAt } : {}),
        ...(draft?.failure ? { previousFailure: draft.failure } : {}),
      };
    const read = await next.read(next.tree.has("package.json") ? [...changedPaths, "package.json"] : changedPaths);
    const changed = read.filter((f) => changedPaths.includes(f.path));
    const dev = devEntrypoint(read);
    const hot = dev !== undefined;
    const switched = draft?.hot !== hot;
    const restart = !hot || switched || changed.some((f) => DEPENDENCY_MANIFESTS.has(f.path));
    const target = { ...current, entrypoint: dev ?? current.entrypoint };
    await beforeApply();
    const [committed, edited] = await Promise.allSettled([
      next.commit(),
      deps
        .withAppEnv(before, target)
        .then((version) => liveEdit(before, version, { files: changed, deletedPaths, restart })),
    ]);
    if (committed.status === "rejected")
      throw edited.status === "rejected"
        ? new AggregateError(
            [committed.reason, edited.reason],
            "saving the edit and writing it into the app both failed",
          )
        : committed.reason;
    const now = Date.now();
    const publishAt = now + publishDelayMs;
    const saved: AppDraft = {
      deploymentId: before.id,
      commit: committed.value,
      ...(edited.status === "rejected"
        ? { failure: errMessage(edited.reason) }
        : !edited.value
          ? { failure: "The saved edit has not been applied" }
          : {}),
      entrypoint: target.entrypoint,
      hot,
      savedBy: actor,
      savedAt: now,
      publishAt,
      reloads: (draft?.reloads ?? 0) + (!hot || switched ? 1 : 0),
    };
    await store.putDraft(saved).catch((put: unknown) => {
      throw edited.status === "rejected" ? new AggregateError([put, edited.reason], "saving the edit failed") : put;
    });
    deps.recordAudit({
      at: now,
      principalId: actor,
      action: "deploy_live_edit",
      resource: `${before.id}@${saved.commit}`,
      scopeLabel: before.ownerScopeId,
    });
    if (edited.status === "rejected") throw edited.reason;
    if (!edited.value) {
      const endpoint = await deps.applyVersion(before.id, { ...target, commit: saved.commit });
      await store.setEndpoint(before.id, endpoint);
      await store.putDraft({ ...saved, failure: undefined });
    }
    return {
      changed: changed.length + deletedPaths.length,
      hot,
      ...(draft ? {} : { first: true }),
      publishAt,
      ...(draft?.failure ? { previousFailure: draft.failure } : {}),
    };
  }

  const publish = (id: string): Promise<boolean> =>
    deps.withDeployLock(id, async () => {
      const d = await store.get(id);
      const draft = await store.draftOf(id);
      if (!d || d.status !== "running" || !draft?.publishAt || draft.publishAt > Date.now()) return false;
      const current = currentVersionOf(d);
      if (!current || !activeDraft(d, draft)) {
        if (d.currentVersion === d.appliedVersion) await store.deleteDraft(id, draft);
        else
          await store.putDraft({
            ...draft,
            publishAt: undefined,
            failure: `Version ${d.currentVersion} interrupted draft publication`,
          });
        return false;
      }
      try {
        const endpoint =
          draft.hot || draft.failure !== undefined || d.currentVersion !== d.appliedVersion || !d.endpoint
            ? await deps.applyVersion(id, { ...current, commit: draft.commit })
            : d.endpoint;
        const v = (await store.addVersionFromCommit(id, draft.commit)) ?? current;
        await deps.markVersionRunning(id, v.version, endpoint);
        await store.deleteDraft(id, draft);
        deps.recordAudit({
          at: Date.now(),
          principalId: draft.savedBy,
          action: "deploy_version",
          resource: `${id}@v${v.version}`,
          scopeLabel: d.ownerScopeId,
        });
        return true;
      } catch (e) {
        const restore = await deps.applyVersion(id, draftVersion(current, draft)).then(
          () => [],
          (r: unknown) => [r],
        );
        const failure = [e, ...restore].map(errMessage).join("; putting the saved edits back also failed: ");
        deps.recordAudit({
          at: Date.now(),
          principalId: draft.savedBy,
          action: "deploy_version",
          resource: `${id}@${draft.commit}`,
          scopeLabel: d.ownerScopeId,
          status: "failed",
          detail: failure,
        });
        await store
          .putDraft({ ...draft, publishAt: undefined, failure, reloads: draft.reloads + 1 })
          .catch((put: unknown) => {
            throw new AggregateError([e, ...restore, put], "publishing the saved edits failed and recording it failed");
          });
        return false;
      }
    });

  async function publishDue(): Promise<number> {
    const published = await deps.leaderLease.hold("deployments:live-edits", async () => {
      const perTenant = await claimThenBind(store.claimDraftTenants, async () => {
        const due = (await store.drafts()).filter((d) => d.publishAt !== undefined && d.publishAt <= Date.now());
        const done = await Promise.all(
          due.map((draft) =>
            publish(draft.deploymentId).catch((e: unknown) => {
              reportFailure("deploy: publish live edits", e, `deployment=${draft.deploymentId}`);
              return false;
            }),
          ),
        );
        return done.filter(Boolean).length;
      });
      return perTenant.reduce((sum, n) => sum + n, 0);
    });
    return published ?? 0;
  }

  return {
    draftFor,
    runningVersion,
    savedHeadOf,
    savedOf,
    changeOf,
    save,
    publishDue,
  };
}
