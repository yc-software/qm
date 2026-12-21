import { tenantKeyed } from "../tenants/cache.ts";
import { selectWorkspaceToken, type SlackWorkspaceSource } from "../slack/web-client.ts";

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

export function personaBindingError(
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

type Base = { botTokenEnc?: string; teamId?: string; version: string };

export function createWorkspaceResolver(
  readToken: (ciphertext: string) => Promise<string>,
  authenticate: (token: string) => Promise<{ team_id?: string; enterprise_id?: string }>,
) {
  const cached = tenantKeyed<{ version?: string; result?: Promise<SlackWorkspace | undefined> }>(() => ({}));
  async function resolve(source: SlackWorkspaceSource | undefined, base: Base | null) {
    const token = selectWorkspaceToken(
      !!base,
      base?.botTokenEnc ? await readToken(base.botTokenEnc) : undefined,
      source?.envBotToken,
    );
    if (!token) return undefined;
    const auth = await authenticate(token);
    if (!auth.team_id) throw new Error("Slack auth.test returned no workspace for the organization.");
    if (base?.teamId && base.teamId !== auth.team_id)
      throw new Error("Slack auth.test disagrees with the organization's saved workspace.");
    return { teamId: auth.team_id, ...(auth.enterprise_id ? { enterpriseId: auth.enterprise_id } : {}) };
  }
  return async (source: SlackWorkspaceSource | undefined, base: Base | null) => {
    if (!base && !source?.envBotToken) return undefined;
    if (!source) return resolve(source, base);
    const cache = cached(source.tenant);
    const version = base?.version ?? "environment";
    if (cache.version === version && cache.result) return cache.result;
    const result = resolve(source, base);
    cache.version = version;
    cache.result = result;
    try {
      return await result;
    } catch (error) {
      if (cache.result === result) delete cache.result;
      throw error;
    }
  };
}
