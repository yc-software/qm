import type { DurableMap } from "../persistence/durable-map.ts";
import type { StoredSlackInstallation } from "./slack-installation.ts";
import { isObj } from "../util/objects.ts";
import { swallowAs } from "../util/errors.ts";
import { jitteredBackoffMs, sleep } from "../util/async.ts";
import { tenantKeyed } from "../tenants/cache.ts";
import { workspaceFallbackToken, type SlackWorkspaceSource } from "../slack/web-client.ts";

export interface SlackWorkspace {
  teamId: string;
  enterpriseId?: string;
}

export function matchesWorkspace(
  workspace: SlackWorkspace | undefined,
  teamId: unknown,
  enterpriseId: unknown,
): boolean {
  return Boolean(workspace && workspace.teamId === teamId && workspace.enterpriseId === (enterpriseId ?? undefined));
}

function personaBindingError(
  record: { personaWorkspace?: SlackWorkspace; teamId?: string; pending?: boolean },
  workspace: SlackWorkspace | "unverified" | undefined,
): string | undefined {
  const binding = record.personaWorkspace;
  if (!binding) return "unbound_persona";
  if (!workspace) return "workspace_not_configured";
  if (workspace === "unverified") return "workspace_unverified";
  if (!matchesWorkspace(binding, workspace.teamId, workspace.enterpriseId)) return "workspace_changed";
  if (!record.pending && record.teamId !== workspace.teamId) return "installation_team_mismatch";
  return undefined;
}

export function workspaceEventError(
  record: { version: string; personaWorkspace?: SlackWorkspace },
  version: string | undefined,
  payload: Record<string, unknown>,
) {
  if (record.version !== version) return "stale_receiver";
  const bindingError = (team: unknown, enterprise: unknown) => {
    if (matchesWorkspace(record.personaWorkspace, team, enterprise)) return undefined;
    return record.personaWorkspace?.teamId === team ? "bound_enterprise_mismatch" : "bound_team_mismatch";
  };
  if (payload.type === "event_callback" && payload.authorizations !== undefined) {
    const authorization: unknown = Array.isArray(payload.authorizations) ? payload.authorizations[0] : undefined;
    if (!isObj(authorization)) return "invalid_authorization";
    return bindingError(
      authorization.team_id === null ? payload.team_id : authorization.team_id,
      authorization.enterprise_id,
    );
  }
  const nestedTeam = isObj(payload.team) ? payload.team : undefined;
  const team = payload.team_id ?? nestedTeam?.id;
  if (nestedTeam?.id != null && nestedTeam.id !== team) return "conflicting_team";
  const installed = isObj(payload.view) ? payload.view.app_installed_team_id : undefined;
  if (installed != null && installed !== team) return "view_team_mismatch";
  const nestedEnterprise = isObj(payload.enterprise) ? payload.enterprise.id : undefined;
  const enterprise: unknown = payload.enterprise_id ?? nestedEnterprise ?? nestedTeam?.enterprise_id;
  if (nestedEnterprise != null && nestedEnterprise !== enterprise) return "conflicting_enterprise";
  if (nestedTeam?.enterprise_id != null && nestedTeam.enterprise_id !== enterprise) return "team_enterprise_mismatch";
  if (payload.context_team_id != null && payload.context_team_id !== team) return "context_team_mismatch";
  if (payload.context_enterprise_id != null && payload.context_enterprise_id !== enterprise)
    return "context_enterprise_mismatch";
  return bindingError(team, enterprise);
}

type Installation = Exclude<StoredSlackInstallation, { kind: "config-token" }>;
type Base = Extract<Installation, { disabled: false }>;

export function isInstallationRecord(record: StoredSlackInstallation | null | undefined): record is Installation {
  return Boolean(record && record.kind !== "config-token");
}

export function isActiveConnected(record: StoredSlackInstallation | null | undefined): record is Base {
  return isInstallationRecord(record) && !record.disabled && !record.pending && Boolean(record.botTokenEnc);
}

export function createWorkspacePolicy(
  map: DurableMap<StoredSlackInstallation>,
  keyFor: (personaId?: string) => string,
  readToken: (ciphertext: string) => Promise<string>,
  authenticate: (token: string) => Promise<{ team_id?: string; enterprise_id?: string }>,
) {
  const cached = tenantKeyed<{
    version?: string;
    result?: Promise<SlackWorkspace | undefined>;
    ready?: SlackWorkspace;
    retryAt?: number;
    outage?: { failures: number; nextAttempt: number };
  }>(() => ({}));
  async function resolve(base: Base | null, token: string) {
    const auth = await authenticate(token);
    if (!auth.team_id) throw new Error("Slack auth.test returned no workspace for the organization.");
    if (base?.teamId && base.teamId !== auth.team_id)
      throw new Error("Slack auth.test disagrees with the organization's saved workspace.");
    return { teamId: auth.team_id, ...(auth.enterprise_id ? { enterpriseId: auth.enterprise_id } : {}) };
  }
  const approvedWorkspace = async (
    source?: SlackWorkspaceSource,
    snapshot?: StoredSlackInstallation | null,
    cachedOnly = false,
  ): Promise<SlackWorkspace | "unverified" | undefined> => {
    if (!source) return undefined;
    const stored = snapshot === undefined ? await map.get(keyFor()) : snapshot;
    const base = isActiveConnected(stored) ? stored : null;
    const fallback = workspaceFallbackToken(isInstallationRecord(stored), source.envBotToken);
    if (!base && !fallback) return undefined;
    const cache = cached(source.tenant);
    const version = base?.version ?? "environment";
    if (cache.version === version && cache.retryAt && cache.retryAt > Date.now())
      return cachedOnly ? "unverified" : cache.result;
    if (cache.retryAt) {
      delete cache.result;
      delete cache.retryAt;
    }
    if (cachedOnly) {
      if (cache.version === version && cache.ready) return cache.ready;
      void approvedWorkspace(source, stored).catch(swallowAs("slack: verify workspace after rotation", undefined));
      return "unverified";
    }
    if (cache.version === version && cache.result) return cache.result;
    const outage = cache.version === version ? cache.outage : undefined;
    const credential = base?.botTokenEnc ? readToken(base.botTokenEnc) : Promise.resolve(fallback);
    let contactedSlack = false;
    const result: Promise<SlackWorkspace | undefined> = credential.then(async (token) => {
      if (!token) return undefined;
      const wait = (outage?.nextAttempt ?? 0) - Date.now();
      if (wait > 0) await sleep(wait);
      if (cache.result !== result) throw new Error("Slack workspace changed during verification.");
      contactedSlack = true;
      return resolve(base, token);
    });
    cache.version = version;
    delete cache.outage;
    delete cache.ready;
    cache.result = result;
    try {
      const workspace = await result;
      if (cache.result === result && workspace) cache.ready = workspace;
      return workspace;
    } catch (error) {
      if (cache.result === result) {
        const seconds = isObj(error) && typeof error.retryAfter === "number" ? error.retryAfter : 0;
        if (contactedSlack && seconds > 0 && Number.isSafeInteger(seconds * 1000)) {
          cache.retryAt = Date.now() + seconds * 1000;
        } else {
          delete cache.result;
          if (contactedSlack) {
            const pauseMs = outage ? jitteredBackoffMs(outage.failures) : 0;
            if (pauseMs)
              console.warn(
                `[slack] workspace check still failing; next attempt paced by ${pauseMs} ms (measured call savings and recovery delay: src/surfaces/INDEX.md, Slack installation)`,
              );
            cache.outage = { failures: (outage?.failures ?? 0) + 1, nextAttempt: Date.now() + pauseMs };
          }
        }
      }
      throw error;
    }
  };
  const reports = tenantKeyed(() => new Map<string, string>());
  return {
    approvedWorkspace,
    async requireWorkspace(source?: SlackWorkspaceSource) {
      const workspace = await approvedWorkspace(source);
      if (!workspace || workspace === "unverified")
        throw new Error("Connect the organization's Slack workspace first.");
      return workspace;
    },
    async personaRecord(
      personaId: string,
      source?: SlackWorkspaceSource,
      purpose?: "status" | "event" | "delivery" | { allowIcon: (binding: SlackWorkspace) => boolean },
    ) {
      const rows = await map.getMany([keyFor(), keyFor(personaId)]);
      const record = rows.find((item) => isInstallationRecord(item) && item.personaId === personaId);
      const base = rows.find((item) => isInstallationRecord(item) && !item.personaId);
      const app =
        isInstallationRecord(record) &&
        !record.disabled &&
        (typeof purpose !== "object" || record.appId) &&
        (purpose !== "delivery" || isActiveConnected(record))
          ? record
          : null;
      if (typeof purpose === "object" && app?.personaWorkspace && !purpose.allowIcon(app.personaWorkspace))
        return { record: null, reason: "config_workspace_mismatch", inactive: false, workspace: undefined };
      const workspace =
        purpose === "status" || app?.personaWorkspace
          ? await approvedWorkspace(source, base ?? null, purpose === "event")
          : undefined;
      const reason = app && personaBindingError(app, workspace);
      return { record: reason ? null : app, reason, inactive: Boolean(reason), workspace };
    },
    async eligiblePersonas(source: SlackWorkspaceSource) {
      const entries = await map.entries();
      const active = entries.flatMap(([key, rec]) =>
        isActiveConnected(rec) && rec.personaId && key === keyFor(rec.personaId) ? [rec] : [],
      );
      const workspace = active.some((record) => record.personaWorkspace)
        ? await approvedWorkspace(source, entries.find(([k]) => k === keyFor())?.[1] ?? null)
        : undefined;
      const reported = reports(source.tenant);
      const inactive = new Map<string, string>();
      const eligible = active.filter((record) => {
        const reason = personaBindingError(record, workspace);
        if (!reason) return true;
        const id = record.personaId!;
        if (reported.get(id) !== reason)
          console.warn(
            `[slack] persona=${id} app=${record.appId ?? "unknown"} team=${record.teamId ?? "unknown"} inactive: ${reason}`,
          );
        inactive.set(id, reason);
        return false;
      });
      reported.clear();
      inactive.forEach((reason, id) => reported.set(id, reason));
      return eligible;
    },
  };
}
