import type { AuditEvent } from "../audit/audit-log.ts";
import { reportFailure } from "../util/errors.ts";
import type { AppDraft, AppVersion, DeployEndpoint, DeployStore, PublishedApp } from "./deploy-store.ts";

export interface PublicationDeps {
  deployStore: DeployStore;
  recordAudit: (e: AuditEvent) => void;
  applyVersion(id: string, version: AppVersion): Promise<DeployEndpoint>;
  markVersionRunning(id: string, version: number, endpoint: DeployEndpoint): Promise<void>;
}

class AppliedPublicationError extends Error {}

export function createCommitPublication(deps: PublicationDeps) {
  const store = deps.deployStore;
  async function restorePublication(
    before: PublishedApp,
    previous: string | null,
    registering: boolean,
    error?: unknown,
  ) {
    if (error instanceof AppliedPublicationError) return;
    const id = before.id;
    try {
      if (registering) {
        const latest = await store.get(id);
        if (latest && latest.currentVersion !== before.currentVersion) {
          if (latest.currentVersion === latest.appliedVersion) return;
          await store.setCurrentVersion(id, before.currentVersion, before.botRollback, "restore");
        }
      }
      await store.restoreCurrentRef(before, previous, registering);
    } catch (error) {
      reportFailure("deploy: restore publication", error, `deployment=${id}`);
    }
  }

  async function publishCommit(
    before: PublishedApp,
    commit: string,
    draft: AppDraft | null,
    audit: { principalId: string; action: "deploy_git_push" | "deploy_version" },
    version: { botActor: boolean; beforeApply: () => Promise<void> },
  ): Promise<AppVersion | null> {
    await version.beforeApply();
    const v = await store.addVersionFromCommit(before.id, commit, version.botActor, draft);
    if (!v) return null;
    const endpoint = await deps.applyVersion(before.id, v);
    try {
      await deps.markVersionRunning(before.id, v.version, endpoint);
    } catch (cause) {
      throw new AppliedPublicationError(`Version ${v.version} applied but recording it failed`, { cause });
    }
    if (draft) await store.deleteDraft(before.id, draft);
    deps.recordAudit({
      at: Date.now(),
      ...audit,
      resource: `${before.id}@v${v.version}`,
      scopeLabel: before.ownerScopeId,
    });
    return v;
  }

  return { restorePublication, publishCommit };
}
