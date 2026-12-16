import { workspaceTeamId } from "./slack-native.ts";
import { COMPOSIO_ENV_KEY } from "../../credentials/keychain.ts";
import { canonicalPerson, samePerson } from "../../directory/person.ts";
import type { DirectoryMember } from "../../directory/directory-store.ts";
import { PrincipalLinkError } from "../../identity/principal-links.ts";
import { scopeId } from "../../types.ts";
import { orgId } from "../../config.ts";
import { externalOrgId } from "../../tenants/external-org.ts";
import { activePrincipal, audit } from "./shared.ts";
import { reportFailure } from "../../util/errors.ts";
import { composioUserId, request } from "./composio.ts";
import type { ApiCtx } from "./route.ts";

export interface SlackAuthTest {
  ok?: boolean;
  user_id?: string;
  team_id?: string;
  bot_id?: string;
  error?: string;
  user?: string;
  team?: string;
}

export type SlackLinkResult =
  { member: DirectoryMember; userId: string; teamId: string } | { status: number; error: string };

export async function linkSlackIdentity(
  ctx: ApiCtx,
  principal: string,
  slack: SlackAuthTest | undefined,
  source: string,
  composioKeys: string[] = [],
): Promise<SlackLinkResult> {
  const { deps } = ctx;
  if (slack?.ok !== true) {
    reportFailure("slack link: auth.test", Error(`Slack auth.test failed: ${slack?.error ?? "no response"}`));
    return { status: 502, error: "link_unavailable" };
  }
  if (slack.bot_id || !/^[UW][A-Z0-9]+$/.test(slack.user_id ?? "") || !/^T[A-Z0-9]+$/.test(slack.team_id ?? ""))
    return { status: 400, error: "not_user" };
  const teamId = await workspaceTeamId(ctx);
  if (!teamId) return { status: 409, error: "workspace_unavailable" };
  if (teamId !== slack.team_id) return { status: 409, error: "wrong_workspace" };
  const members = (await deps.directory.list()).filter(
    (m) => m.slackId === slack.user_id || m.principalId === slack.user_id,
  );
  if (members.length !== 1 || members[0]!.type !== "internal") return { status: 409, error: "member_unavailable" };
  const member = members[0]!;
  const linked = { member, userId: slack.user_id!, teamId: slack.team_id! };
  await deps.identity.refresh(true);
  if (!(await activePrincipal(deps, member.principalId)) || !(await activePrincipal(deps, principal)))
    return { status: 403, error: "inactive_account" };
  if (samePerson(member.principalId, principal)) return linked;
  const existingCredentials = (await deps.keychain?.listByOwner(member.principalId)) ?? [];
  const projectKeys = new Set(composioKeys);
  const org = scopeId("org", orgId());
  for (const candidate of await deps.serviceCreds.listServiceCredentials(org)) {
    if (candidate.envKey !== COMPOSIO_ENV_KEY || !candidate.hasSecret) continue;
    const material = await deps.serviceCreds.getServiceCredentialSecret(org, candidate.slug);
    if (!material?.secret) throw Error("Could not inspect existing connections");
    projectKeys.add(material.secret);
  }
  let hasPriorAccounts = false;
  for (const projectKey of projectKeys) {
    const priorAccounts = await request(
      ctx,
      projectKey,
      `/connected_accounts?${new URLSearchParams({ user_ids: composioUserId(externalOrgId(), member.principalId), limit: "1" })}`,
    );
    if (!Array.isArray(priorAccounts.items)) throw Error("Could not inspect existing connections");
    hasPriorAccounts ||= priorAccounts.items.length > 0;
  }
  if (existingCredentials.length || hasPriorAccounts) return { status: 409, error: "established_account" };
  if (canonicalPerson(member.principalId) !== member.principalId) return { status: 409, error: "already_linked" };
  try {
    await deps.principalLinks.link({
      principalId: member.principalId,
      canonicalId: principal,
      evidence: `Slack OAuth user ${slack.user_id} in workspace ${slack.team_id}, ${source}`,
      linkedBy: principal,
    });
  } catch (error) {
    if (!(error instanceof PrincipalLinkError)) throw error;
    reportFailure("slack link", error, `${member.principalId} -> ${principal}`);
    return { status: 409, error: "slack_link_failed" };
  }
  await deps.identity.refresh(true);
  audit(ctx, {
    principalId: principal,
    action: "principal_link.create",
    resource: `${member.principalId} -> ${principal}`,
    scopeLabel: org,
  });
  return linked;
}
