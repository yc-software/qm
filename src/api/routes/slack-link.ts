import { workspaceSlackBotToken } from "../../slack/web-client.ts";
import { COMPOSIO_ENV_KEY } from "../../credentials/keychain.ts";
import { canonicalPerson, samePerson } from "../../directory/person.ts";
import type { DirectoryMember } from "../../directory/directory-store.ts";
import { PrincipalLinkError } from "../../identity/principal-links.ts";
import { scopeId } from "../../types.ts";
import { orgId } from "../../config.ts";
import { externalOrgId } from "../../tenants/external-org.ts";
import { activePrincipal, audit } from "./shared.ts";
import { composioUserId, request } from "./composio.ts";
import type { ApiCtx } from "./route.ts";

export interface SlackAuthTest {
  ok?: boolean;
  user_id?: string;
  team_id?: string;
  bot_id?: string;
  user?: string;
  team?: string;
}

export type SlackLinkResult =
  { member: DirectoryMember; userId: string; teamId: string } | { status: number; error: string; message: string };

export async function linkSlackIdentity(
  ctx: ApiCtx,
  principal: string,
  slack: SlackAuthTest | undefined,
  source: string,
  composioKeys: string[] = [],
): Promise<SlackLinkResult> {
  const { deps } = ctx;
  if (
    slack?.ok !== true ||
    slack.bot_id ||
    !/^[UW][A-Z0-9]+$/.test(slack.user_id ?? "") ||
    !/^T[A-Z0-9]+$/.test(slack.team_id ?? "")
  )
    return { status: 400, error: "not_user", message: "Connect your personal Slack account, not a bot account." };
  const installation = await deps.slackInstallation.get();
  let teamId = installation?.teamId;
  const botToken = teamId ? "" : (installation?.botToken ?? (await workspaceSlackBotToken(deps, ctx.tenant?.id)));
  if (!teamId && botToken) {
    const response = await (deps.slackInstallationFetch ?? fetch)("https://slack.com/api/auth.test", {
      method: "POST",
      headers: { authorization: `Bearer ${botToken}` },
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    const bot = (await response.json()) as { ok?: boolean; team_id?: string };
    if (response.ok && bot.ok) teamId = bot.team_id;
  }
  if (!teamId)
    return {
      status: 409,
      error: "workspace_unavailable",
      message:
        "Slack access is authorized. Ask an administrator to finish installing the company bot, then check the connection again.",
    };
  if (teamId !== slack.team_id)
    return {
      status: 409,
      error: "wrong_workspace",
      message: "Connect the Slack workspace where your company uses QM.",
    };
  const members = (await deps.directory.list()).filter(
    (m) => m.slackId === slack.user_id || m.principalId === slack.user_id,
  );
  if (members.length !== 1 || members[0]!.type !== "internal")
    return {
      status: 409,
      error: "member_unavailable",
      message:
        "QM could not find your company Slack membership. Message the bot and try again, or ask your administrator for help.",
    };
  const member = members[0]!;
  const linked = { member, userId: slack.user_id!, teamId: slack.team_id! };
  await deps.identity.refresh(true);
  if (!(await activePrincipal(deps, member.principalId)) || !(await activePrincipal(deps, principal)))
    return {
      status: 403,
      error: "inactive_account",
      message: "An account is inactive. Ask your administrator for help.",
    };
  if (samePerson(member.principalId, principal)) return linked;
  const existingCredentials = (await deps.keychain?.listByOwner(member.principalId)) ?? [];
  const projectKeys = new Set(composioKeys);
  const org = scopeId("org", orgId());
  for (const candidate of (await deps.serviceCreds?.listServiceCredentials(org)) ?? []) {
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
  if (existingCredentials.length || hasPriorAccounts)
    return {
      status: 409,
      error: "established_account",
      message:
        "Your Slack identity already has connected services. Ask your administrator to combine these accounts so those connections are preserved.",
    };
  if (canonicalPerson(member.principalId) !== member.principalId)
    return {
      status: 409,
      error: "already_linked",
      message: "This Slack identity is connected to another QM account. Ask your administrator for help.",
    };
  try {
    await deps.principalLinks.link({
      principalId: member.principalId,
      canonicalId: principal,
      evidence: `Slack OAuth user ${slack.user_id} in workspace ${slack.team_id}, ${source}`,
      linkedBy: principal,
    });
  } catch (error) {
    if (!(error instanceof PrincipalLinkError)) throw error;
    return {
      status: 409,
      error: "slack_link_failed",
      message: "These accounts need an administrator's help to connect. Your existing data has not been moved.",
    };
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
