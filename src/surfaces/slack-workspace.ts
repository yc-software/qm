import { tenantKeyed } from "../tenants/cache.ts";
import type { SlackWorkspaceSource } from "../slack/web-client.ts";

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

type Base = { botTokenEnc?: string; teamId?: string; version: string };

export function createWorkspaceResolver(
  readToken: (ciphertext: string) => Promise<string>,
  authenticate: (token: string) => Promise<{ team_id?: string; enterprise_id?: string }>,
) {
  const cached = tenantKeyed<{ version?: string; workspace?: SlackWorkspace }>(() => ({}));
  return async (source: SlackWorkspaceSource | undefined, base: Base | null) => {
    const cache = source && cached(source.tenant);
    const version = base?.version ?? "environment";
    if (!base && !source?.envBotToken) return undefined;
    if (cache?.version === version) return cache.workspace;
    const token = base?.botTokenEnc ? await readToken(base.botTokenEnc) : source?.envBotToken;
    if (!token) return undefined;
    const auth = await authenticate(token);
    if (!auth.team_id) throw new Error("Slack auth.test returned no workspace for the organization.");
    if (base?.teamId && base.teamId !== auth.team_id)
      throw new Error("Slack auth.test disagrees with the organization's saved workspace.");
    const workspace = { teamId: auth.team_id, ...(auth.enterprise_id ? { enterpriseId: auth.enterprise_id } : {}) };
    if (cache) Object.assign(cache, { version, workspace });
    return workspace;
  };
}
