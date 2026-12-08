import { SLACK_CONVERSATIONS_CREATE_NAME_MAX, slackChannelSlug } from "../../plugins/chassis/src/slack-channel-slug.ts";
import type { DirectoryChannel, DirectoryMember } from "../directory/directory-store.ts";
import { directorySlackId } from "../directory/person.ts";
import {
  slackApiCall,
  workspaceSlackBotToken,
  type SlackWebClientFactory,
  type WorkspaceSlackDeps,
} from "../slack/web-client.ts";
import type { TeamStore } from "../teams/teams.ts";
import type { Tenant } from "../tenants/context.ts";
import { parseScopeId, scopeId, type ScopeId } from "../types.ts";
import { reportFailure, swallowAs } from "../util/errors.ts";
import type { PersonaResult, PersonaService, PersonaView } from "./persona-service.ts";
import { useGrants } from "./persona-schema.ts";
import type { PersonaAccessEntry } from "./persona-store.ts";

interface SlackApiResponse {
  ok?: boolean;
  error?: string;
  errors?: Array<{ user?: string; error?: string }>;
  channel?: { id?: string; name?: string; is_private?: boolean };
}

export interface PersonaSlackDeps extends WorkspaceSlackDeps {
  tenant: Tenant;
  personas: Pick<PersonaService, "create" | "pinnedIn">;
  slackWebClient?: SlackWebClientFactory;
  teams?: Pick<TeamStore, "memberPrincipalIds">;
  isActive(principalId: string): boolean;
  refreshIdentity?(): Promise<void>;
  directoryMembersFor(principalIds: readonly string[]): Promise<Map<string, DirectoryMember>>;
  upsertChannels(
    channels: DirectoryChannel[],
    channelMembers: Array<{ channelId: string; principalId: string }>,
    syncedAt: number,
    channelRosterIds: string[],
    revocations: Array<{ channelId: string; principalId: string }>,
    partial: boolean,
  ): Promise<boolean>;
}

export type ProvisionSlackResult =
  | {
      ok: true;
      persona: PersonaView;
      slackChannel: { channelId: string; name: string; isPrivate: boolean; invited?: number };
      slackWarning?: string;
    }
  | { ok: false; status: number; error: string; message: string }
  | { ok: false; personaResult: PersonaResult<PersonaView> };

function mergePinnedChannel(access: readonly PersonaAccessEntry[], channelScope: ScopeId): PersonaAccessEntry[] {
  return [
    ...access.filter((entry) => entry.scopeId !== channelScope),
    { scopeId: channelScope, role: "read", pinned: true },
  ];
}

const INVITE_OK_ERRORS = new Set(["already_in_channel", "cant_invite_self"]);
const SLACK_CONVERSATIONS_INVITE_USERS_MAX = 1000;

async function inviteAccessToSlackChannel(
  deps: PersonaSlackDeps,
  botToken: string,
  channelId: string,
  access: readonly PersonaAccessEntry[],
): Promise<{ invited: number; warning?: string }> {
  const personalRefs: string[] = [];
  const teamIds: string[] = [];
  for (const entry of useGrants(access)) {
    const { kind, ref } = parseScopeId(entry.scopeId);
    if (kind === "personal" && ref) personalRefs.push(ref);
    else if (kind === "team" && ref) teamIds.push(ref);
  }
  if (!personalRefs.length && !teamIds.length) return { invited: 0 };
  if (deps.refreshIdentity) {
    try {
      await deps.refreshIdentity();
    } catch (err) {
      reportFailure("persona slack invite: identity refresh", err);
      return {
        invited: 0,
        warning: "Channel created, but invitations were skipped because current account status could not be verified.",
      };
    }
  }
  let teamLookupFailed = false;
  const teamMembers =
    teamIds.length && deps.teams
      ? await deps.teams.memberPrincipalIds(deps.tenant, teamIds).catch((err) => {
          teamLookupFailed = true;
          return swallowAs("persona slack invite: team members", [] as string[])(err);
        })
      : [];
  const principals = [...new Set([...personalRefs, ...teamMembers])].filter((pid) => deps.isActive(pid));
  const parts: string[] = [];
  if (teamLookupFailed) parts.push("team members could not be loaded");
  if (!principals.length)
    return {
      invited: 0,
      ...(parts.length ? { warning: `Channel created, but ${parts.join("; ")}.` } : {}),
    };
  const members = await deps
    .directoryMembersFor(principals)
    .catch(swallowAs("persona slack invite: directory members", new Map<string, DirectoryMember>()));
  const principalBySlackId = new Map<string, string>();
  let missingSlackCount = 0;
  for (const pid of principals) {
    const matched = members.get(pid);
    if (matched && !deps.isActive(matched.principalId)) continue;
    const slackId = directorySlackId(matched);
    if (slackId) {
      if (!principalBySlackId.has(slackId)) principalBySlackId.set(slackId, matched?.principalId ?? pid);
    } else {
      missingSlackCount++;
    }
  }
  const users = [...principalBySlackId.keys()];
  const invitedPrincipals: string[] = [];
  const inviteErrors: string[] = [];
  for (let i = 0; i < users.length; i += SLACK_CONVERSATIONS_INVITE_USERS_MAX) {
    const chunk = users.slice(i, i + SLACK_CONVERSATIONS_INVITE_USERS_MAX);
    const res = await slackApiCall<SlackApiResponse>(
      botToken,
      "conversations.invite",
      { channel: channelId, users: chunk.join(","), force: true },
      deps.slackWebClient,
    ).catch(swallowAs("persona slack invite", { ok: false, error: "request_failed" } as SlackApiResponse));
    const failedByUser = new Map<string, string>();
    const okErrorUsers = new Set<string>();
    for (const item of res.errors ?? []) {
      if (!item.user || !item.error) continue;
      if (INVITE_OK_ERRORS.has(item.error)) okErrorUsers.add(item.user);
      else failedByUser.set(item.user, item.error);
    }
    if (res.ok === true || (res.error && INVITE_OK_ERRORS.has(res.error))) {
      for (const user of chunk) {
        const failed = failedByUser.get(user);
        if (failed) inviteErrors.push(failed);
        else invitedPrincipals.push(principalBySlackId.get(user)!);
      }
    } else if (res.errors?.length) {
      for (const user of okErrorUsers) invitedPrincipals.push(principalBySlackId.get(user)!);
      if (failedByUser.size > 0) inviteErrors.push(...failedByUser.values());
    } else {
      inviteErrors.push(...chunk.map(() => res.error ?? "invite_failed"));
    }
  }
  if (missingSlackCount > 0)
    parts.push(
      `${missingSlackCount} ${missingSlackCount === 1 ? "person has" : "people have"} no linked Slack account`,
    );
  if (inviteErrors.length > 0)
    parts.push(
      `Slack couldn't invite ${inviteErrors.length} ${inviteErrors.length === 1 ? "member" : "members"} (${[...new Set(inviteErrors)].join(", ")})`,
    );
  return {
    invited: invitedPrincipals.length,
    ...(parts.length ? { warning: `Channel created, but ${parts.join("; ")}.` } : {}),
  };
}

export async function provisionPersonaSlackChannel(
  deps: PersonaSlackDeps,
  principalId: string,
  body: Record<string, unknown>,
  access: readonly PersonaAccessEntry[],
  spec: unknown,
): Promise<ProvisionSlackResult> {
  if (!spec || typeof spec !== "object" || Array.isArray(spec) || typeof (spec as { name?: unknown }).name !== "string")
    return { ok: false, status: 400, error: "invalid", message: "slack.createChannel.name must be a string" };
  const rawPrivate = (spec as { isPrivate?: unknown }).isPrivate;
  if (rawPrivate !== undefined && typeof rawPrivate !== "boolean")
    return { ok: false, status: 400, error: "invalid", message: "slack.createChannel.isPrivate must be a boolean" };
  const channelName = slackChannelSlug((spec as { name: string }).name, false);
  if (!channelName)
    return { ok: false, status: 400, error: "invalid", message: "Slack channel name must contain letters or digits" };
  if (channelName.length > SLACK_CONVERSATIONS_CREATE_NAME_MAX)
    return {
      ok: false,
      status: 400,
      error: "invalid",
      message: `Slack channel name must be at most ${SLACK_CONVERSATIONS_CREATE_NAME_MAX} characters`,
    };
  const botToken = await workspaceSlackBotToken(deps, deps.tenant.id);
  if (!botToken)
    return {
      ok: false,
      status: 400,
      error: "slack_not_configured",
      message: "Slack is not configured on this workspace.",
    };
  const requestedPins = access.filter((entry) => entry.pinned === true).map((entry) => entry.scopeId);
  if (requestedPins.length) {
    const existingPins = await deps.personas.pinnedIn(requestedPins);
    const conflict = requestedPins.find((scope) => existingPins.has(scope));
    if (conflict)
      return {
        ok: false,
        status: 400,
        error: "invalid",
        message: `${conflict} already has another persona pinned; unpin it there first`,
      };
  }
  const isPrivate = rawPrivate ?? true;
  const createdAt = Date.now();
  let createdChannel: SlackApiResponse;
  try {
    createdChannel = await slackApiCall<SlackApiResponse>(
      botToken,
      "conversations.create",
      { name: channelName, is_private: isPrivate },
      deps.slackWebClient,
    );
  } catch (error) {
    reportFailure(`persona create: slack conversations.create (#${channelName})`, error);
    const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
    const rateLimited = code === "slack_webapi_rate_limited_error";
    return {
      ok: false,
      status: rateLimited ? 429 : 502,
      error: "slack_channel_create_failed",
      message: rateLimited
        ? `Slack rate-limited creating #${channelName}. Try again in a moment.`
        : `Couldn't reach Slack to create #${channelName}.`,
    };
  }
  if (!createdChannel.ok || !createdChannel.channel?.id) {
    const code = createdChannel.error ?? "unknown";
    return {
      ok: false,
      status: 400,
      error: code === "name_taken" ? "slack_channel_exists" : "slack_channel_create_failed",
      message:
        code === "name_taken"
          ? `A Slack channel named #${channelName} already exists. Pick a different name or link the existing channel.`
          : `Couldn't create #${channelName} in Slack (${code}).`,
    };
  }
  const createdId = createdChannel.channel.id;
  const createdName = createdChannel.channel.name || channelName;
  const createdPrivate = createdChannel.channel.is_private ?? isPrivate;
  const archiveOrphan = async (): Promise<string | undefined> => {
    try {
      const res = await slackApiCall<SlackApiResponse>(
        botToken,
        "conversations.archive",
        { channel: createdId },
        deps.slackWebClient,
      );
      if (res.ok === true || res.error === "already_archived") return undefined;
      const reason = res.error ?? "unknown";
      reportFailure(`persona create: rollback archive slack channel ${createdId} (#${createdName})`, new Error(reason));
      return reason;
    } catch (err) {
      reportFailure(`persona create: rollback archive slack channel ${createdId} (#${createdName})`, err);
      return "request_failed";
    }
  };
  let created: PersonaResult<PersonaView>;
  try {
    created = await deps.personas.create(principalId, {
      ...body,
      access: mergePinnedChannel(access, scopeId("channel", createdId)),
    });
  } catch (error) {
    await archiveOrphan();
    throw error;
  }
  if (created.status !== "ok") {
    const archiveError = await archiveOrphan();
    if (archiveError && created.status === "invalid") {
      return {
        ok: false,
        personaResult: {
          status: "invalid",
          message: `${created.message} (also could not archive Slack channel #${createdName} [${createdId}]: ${archiveError})`,
        },
      };
    }
    return { ok: false, personaResult: created };
  }
  await deps
    .upsertChannels(
      [{ channelId: createdId, name: createdName, isPrivate: createdPrivate }],
      [],
      createdAt,
      [],
      [],
      true,
    )
    .catch(swallowAs("persona create: directory upsert channel", false));
  const invite = await inviteAccessToSlackChannel(deps, botToken, createdId, access);
  return {
    ok: true,
    persona: created.value,
    slackChannel: { channelId: createdId, name: createdName, isPrivate: createdPrivate, invited: invite.invited },
    ...(invite.warning ? { slackWarning: invite.warning } : {}),
  };
}
