import { ErrorCode, type WebAPIPlatformError } from "@slack/web-api";
import { redactSecrets } from "../../plugins/chassis/src/redact-secrets.ts";
import { slackChannelSlug } from "../../plugins/chassis/src/slack-channel-slug.ts";
import { personIds } from "../directory/person.ts";
import { resolveBranding } from "../resolution/branding.ts";
import { createExactSecretValueMasker } from "../security/secret-masking.ts";
import { slackWebClient } from "../slack/web-client.ts";
import { parseScopeId, scopeId, type ScopeId } from "../types.ts";
import { errMessage, swallowAs } from "../util/errors.ts";
import { orgScope } from "../api/routes/shared.ts";
import { tenantOf, type ApiCtx } from "../api/routes/route.ts";
import type { PersonaAccessEntry } from "./persona-store.ts";

export interface SlackApiResponse {
  ok?: boolean;
  error?: string;
  channel?: { id?: string; name?: string; is_private?: boolean };
}

function isSlackUserId(value: string): boolean {
  if (value.length < 9) return false;
  const first = value.charCodeAt(0);
  if (first !== 85 && first !== 87) return false;
  for (let i = 1; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (!((code >= 65 && code <= 90) || (code >= 48 && code <= 57))) return false;
  }
  return true;
}

export async function workspaceSlackBotToken(ctx: ApiCtx): Promise<string> {
  const managed = await ctx.deps.slackInstallation.get().catch(swallowAs("persona slack: installation", null));
  return managed?.botToken ?? ctx.deps.slackEnvBotToken ?? "";
}

export async function slackApiCall(
  ctx: ApiCtx,
  token: string,
  method: string,
  payload: Record<string, unknown>,
): Promise<SlackApiResponse> {
  const client = slackWebClient(token, ctx.deps.slackWebClient);
  try {
    return (await client.apiCall(method, payload)) as SlackApiResponse;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === ErrorCode.PlatformError)
      return (error as WebAPIPlatformError).data as SlackApiResponse;
    throw new Error(createExactSecretValueMasker([token])(redactSecrets(errMessage(error))), { cause: error });
  }
}

export function normalizeNewChannelName(raw: string): string {
  return slackChannelSlug(raw);
}

export function mergePinnedChannel(access: readonly PersonaAccessEntry[], channelScope: ScopeId): PersonaAccessEntry[] {
  return [
    ...access.filter((entry) => entry.scopeId !== channelScope),
    { scopeId: channelScope, role: "read", pinned: true },
  ];
}

export async function inviteAccessToSlackChannel(
  ctx: ApiCtx,
  botToken: string,
  channelId: string,
  access: readonly PersonaAccessEntry[],
): Promise<{ invited: number; principals: string[]; warning?: string }> {
  const personalRefs: string[] = [];
  const teamIds: string[] = [];
  for (const entry of access) {
    const { kind, ref } = parseScopeId(entry.scopeId);
    if (kind === "personal" && ref) personalRefs.push(ref);
    else if (kind === "team" && ref) teamIds.push(ref);
  }
  const teamMembers =
    teamIds.length && ctx.deps.teams
      ? await ctx.deps.teams
          .memberPrincipalIds(tenantOf(ctx), teamIds)
          .catch(swallowAs("persona slack invite: team members", []))
      : [];
  const principals = [...new Set([...personalRefs, ...teamMembers])];
  if (!principals.length) return { invited: 0, principals: [] };
  const directoryMembers = await ctx.deps.directory
    .getMany([...new Set(principals.flatMap((pid) => personIds(pid)))])
    .catch(swallowAs("persona slack invite: directory members", new Map()));
  const principalBySlackId = new Map<string, string>();
  let missingSlackCount = 0;
  for (const pid of principals) {
    const aliases = personIds(pid);
    const matched = aliases.map((alias) => directoryMembers.get(alias)).find((m) => m !== undefined);
    const slackId = matched?.slackId ?? aliases.find(isSlackUserId);
    if (slackId) {
      if (!principalBySlackId.has(slackId)) principalBySlackId.set(slackId, matched?.principalId ?? pid);
    } else {
      missingSlackCount++;
    }
  }
  const users = [...principalBySlackId.keys()];
  const invitedPrincipals: string[] = [];
  const inviteErrors: string[] = [];
  const okOrPresent = (res: SlackApiResponse) =>
    res.ok === true || res.error === "already_in_channel" || res.error === "cant_invite_self";
  if (users.length) {
    const batch = await slackApiCall(ctx, botToken, "conversations.invite", {
      channel: channelId,
      users: users.join(","),
    }).catch(swallowAs("persona slack invite: batch", { ok: false, error: "request_failed" }));
    if (okOrPresent(batch)) {
      for (const user of users) invitedPrincipals.push(principalBySlackId.get(user)!);
    } else if (users.length > 1) {
      for (const user of users) {
        const single = await slackApiCall(ctx, botToken, "conversations.invite", {
          channel: channelId,
          users: user,
        }).catch(swallowAs(`persona slack invite: ${user}`, { ok: false, error: "request_failed" }));
        if (okOrPresent(single)) invitedPrincipals.push(principalBySlackId.get(user)!);
        else inviteErrors.push(single.error ?? "invite_failed");
      }
    } else {
      inviteErrors.push(batch.error ?? "invite_failed");
    }
  }
  const invited = invitedPrincipals.length;
  const parts: string[] = [];
  if (missingSlackCount > 0)
    parts.push(
      `${missingSlackCount} ${missingSlackCount === 1 ? "person has" : "people have"} no linked Slack account`,
    );
  if (inviteErrors.length > 0)
    parts.push(
      `Slack couldn't invite ${inviteErrors.length} ${inviteErrors.length === 1 ? "member" : "members"} (${[...new Set(inviteErrors)].join(", ")})`,
    );
  return {
    invited,
    principals: invitedPrincipals,
    ...(parts.length ? { warning: `Channel created, but ${parts.join("; ")}.` } : {}),
  };
}

export async function credentialExposureWarning(
  ctx: ApiCtx,
  botName: string,
  scopes: readonly string[],
  services: readonly string[],
  allOwn = true,
): Promise<string | null> {
  let hasOrg = false;
  const channelRefs: string[] = [];
  for (const scope of scopes) {
    const { kind, ref } = parseScopeId(scope);
    if (kind === "org") hasOrg = true;
    else if (kind === "channel" && ref) channelRefs.push(ref);
  }
  const privacies = channelRefs.length
    ? await Promise.all(
        channelRefs.map(async (ref) => ({
          ref,
          isPrivate: await ctx.deps.directory
            .channelPrivacy(ref)
            .catch(swallowAs("credential guard: channel privacy", undefined)),
        })),
      )
    : [];
  const publicRefs = privacies.filter((c) => c.isPrivate === false).map((c) => c.ref);
  if (!hasOrg && !publicRefs.length) return null;
  const channels = publicRefs.length
    ? await ctx.app.directoryChannels().catch(swallowAs("credential guard: channel names", []))
    : [];
  const names = new Map(channels.map((c) => [c.channelId, c.name]));
  const publicChannels = publicRefs.map((ref) => {
    const raw = names.get(ref) ?? ref;
    return raw.startsWith("#") ? raw : `#${raw}`;
  });
  const branding = await resolveBranding(ctx.deps.config, orgScope(ctx.deps), ctx.deps.brandingDefault);
  const org = branding.orgName?.trim() || "your organization";
  const fmt = new Intl.ListFormat("en", { type: "conjunction" });
  const uniqueServices = [...new Set(services)];
  const ownerPrefix = allOwn ? "your" : "the attached";
  const credPhrase = `${ownerPrefix} ${fmt.format(uniqueServices)} ${uniqueServices.length === 1 ? "credential" : "credentials"}`;
  if (publicChannels.length)
    return `Anyone in ${org} can join ${fmt.format(publicChannels)} and use ${credPhrase} through ${botName}.`;
  return `Anyone in ${org} can use ${credPhrase} through ${botName}.`;
}

export async function teamNamesForAccess(
  ctx: ApiCtx,
  access: ReadonlyArray<{ scopeId: string }>,
): Promise<ReadonlyMap<string, string> | undefined> {
  if (!access.some((grant) => grant.scopeId.startsWith("team:"))) return undefined;
  const teams = (await ctx.deps.teams?.list(tenantOf(ctx)).catch(swallowAs("persona grantee labels: teams", []))) ?? [];
  return new Map(teams.map((team) => [team.id, team.name]));
}

export function pinnedChannelScope(channelId: string): ScopeId {
  return scopeId("channel", channelId);
}
