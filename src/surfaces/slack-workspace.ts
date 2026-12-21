import type { DurableMap } from "../persistence/durable-map.ts";
import type { StoredSlackInstallation } from "./slack-installation.ts";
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
  workspace: SlackWorkspace | undefined,
): string | undefined {
  const binding = record.personaWorkspace;
  if (!binding) return "missing_workspace_binding";
  if (!workspace) return "workspace_not_configured";
  if (!record.pending && record.teamId !== binding.teamId) return "installation_team_mismatch";
  if (!matchesWorkspace(workspace, binding.teamId, binding.enterpriseId)) return "workspace_changed";
  return undefined;
}

export function workspaceEventError(
  record: { version: string; personaWorkspace?: SlackWorkspace },
  version: string | undefined,
  payload: Record<string, unknown>,
) {
  if (record.version !== version) return "stale_receiver";
  const envelope = payload as { team?: { id?: string }; enterprise?: { id?: string } };
  const team = payload.team_id ?? envelope.team?.id;
  const enterprise = payload.enterprise_id ?? envelope.enterprise?.id;
  if (!matchesWorkspace(record.personaWorkspace, team, enterprise)) return "invalid_workspace";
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
  const cached = tenantKeyed<{ version?: string; result?: Promise<SlackWorkspace | undefined> }>(() => ({}));
  async function resolve(base: Base | null, fallback: string) {
    const token = base?.botTokenEnc ? await readToken(base.botTokenEnc) : fallback;
    if (!token) return undefined;
    const auth = await authenticate(token);
    if (!auth.team_id) throw new Error("Slack auth.test returned no workspace for the organization.");
    if (base?.teamId && base.teamId !== auth.team_id)
      throw new Error("Slack auth.test disagrees with the organization's saved workspace.");
    return { teamId: auth.team_id, ...(auth.enterprise_id ? { enterpriseId: auth.enterprise_id } : {}) };
  }
  const approvedWorkspace = async (source?: SlackWorkspaceSource, snapshot?: StoredSlackInstallation | null) => {
    const stored = snapshot === undefined ? await map.get(keyFor()) : snapshot;
    const base = isActiveConnected(stored) ? stored : null;
    const fallback = workspaceFallbackToken(!!stored, source?.envBotToken);
    if (!base && !fallback) return undefined;
    if (!source) return resolve(base, fallback);
    const cache = cached(source.tenant);
    const version = base?.version ?? "environment";
    if (cache.version === version && cache.result) return cache.result;
    const result = resolve(base, fallback);
    cache.version = version;
    cache.result = result;
    try {
      return await result;
    } catch (error) {
      if (cache.result === result) delete cache.result;
      throw error;
    }
  };
  const reports = tenantKeyed(() => new Map<string, string>());
  async function assess(
    records: Base[],
    base: StoredSlackInstallation | null,
    source?: SlackWorkspaceSource,
    forStatus = false,
  ) {
    const workspace =
      forStatus || records.some((record) => record.personaWorkspace)
        ? await approvedWorkspace(source, base)
        : undefined;
    const results = records.map((record) => {
      const reason = personaBindingError(record, workspace);
      return reason ? { record: null, reason, inactive: record } : { record };
    });
    return { results, workspace };
  }
  return {
    async requireWorkspace(source?: SlackWorkspaceSource) {
      const workspace = await approvedWorkspace(source);
      if (!workspace) throw new Error("Connect the organization's Slack workspace first.");
      return workspace;
    },
    async personaRecord(personaId: string, source?: SlackWorkspaceSource, forStatus = false) {
      const rows = await map.getMany([keyFor(), keyFor(personaId)]);
      const record = rows.find((item) => isInstallationRecord(item) && item.personaId === personaId);
      const base = rows.find((item) => isInstallationRecord(item) && !item.personaId);
      const records = isInstallationRecord(record) && !record.disabled ? [record] : [];
      const {
        results: [result],
        workspace,
      } = await assess(records, base ?? null, source, forStatus);
      return { record: result?.record ?? null, reason: result?.reason, inactive: result?.inactive, workspace };
    },
    async eligiblePersonas(source?: SlackWorkspaceSource) {
      const entries = await map.entries();
      const active = entries.flatMap(([key, rec]) =>
        isActiveConnected(rec) && rec.personaId && key === keyFor(rec.personaId) ? [rec] : [],
      );
      const { results } = await assess(active, entries.find(([k]) => k === keyFor())?.[1] ?? null, source);
      const reported = source && reports(source.tenant);
      const inactive = new Map<string, string>();
      const eligible = results.flatMap(({ record, reason, inactive: app }) => {
        if (record) return [record];
        const id = app.personaId!;
        if (reported?.get(id) !== reason) console.warn(`[slack] persona=${id} inactive: ${reason}`);
        inactive.set(id, reason);
        return [];
      });
      reported?.clear();
      inactive.forEach((reason, id) => reported?.set(id, reason));
      return eligible;
    },
  };
}
