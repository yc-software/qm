import { slackChannelSlug } from "../../plugins/chassis/src/slack-channel-slug.ts";
import type { DirectoryChannel, DirectoryMember } from "../directory/directory-store.ts";
import { directorySlackId, personIds } from "../directory/person.ts";
import { slackApiCall, workspaceSlackBotToken, type SlackWebClientFactory } from "../slack/web-client.ts";
import type { TeamStore } from "../teams/teams.ts";
import type { Tenant } from "../tenants/context.ts";
import { parseScopeId, scopeId, type ScopeId } from "../types.ts";
import { swallowAs } from "../util/errors.ts";
import type { PersonaResult, PersonaService, PersonaView } from "./persona-service.ts";
import type { PersonaAccessEntry } from "./persona-store.ts";

interface SlackApiResponse {
  ok?: boolean;
  error?: string;
  errors?: Array<{ user?: string; error?: string }>;
  channel?: { id?: string; name?: string; is_private?: boolean };
}

export interface PersonaSlackDeps {
  tenant: Tenant;
  personas: PersonaService;
  slackInstallation: { get(): Promise<{ botToken?: string } | null> };
  slackEnvBotToken?: string;
  slackWebClient?: SlackWebClientFactory;
  teams?: Pick<TeamStore, "memberPrincipalIds">;
  directory: {
    getMany(principalIds: readonly string[]): Promise<Map<string, DirectoryMember>>;
    getBySlackIds(slackIds: readonly string[]): Promise<Map<string, DirectoryMember>>;
    channelsByIds(tenant: Tenant, channelIds: readonly string[]): Promise<Map<string, DirectoryChannel>>;
  };
  channelMember(channelId: string, principalId: string): Promise<boolean>;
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

async function inviteAccessToSlackChannel(
  deps: PersonaSlackDeps,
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
    teamIds.length && deps.teams
      ? await deps.teams
          .memberPrincipalIds(deps.tenant, teamIds)
          .catch(swallowAs("persona slack invite: team members", []))
      : [];
  const principals = [...new Set([...personalRefs, ...teamMembers])];
  if (!principals.length) return { invited: 0, principals: [] };
  const aliases = [...new Set(principals.flatMap((pid) => personIds(pid)))];
  const [directoryMembers, bySlackId] = await Promise.all([
    deps.directory
      .getMany(aliases)
      .catch(swallowAs("persona slack invite: directory members", new Map<string, DirectoryMember>())),
    deps.directory
      .getBySlackIds(aliases)
      .catch(swallowAs("persona slack invite: directory slack ids", new Map<string, DirectoryMember>())),
  ]);
  const principalBySlackId = new Map<string, string>();
  let missingSlackCount = 0;
  for (const pid of principals) {
    const matched = personIds(pid)
      .map((alias) => directoryMembers.get(alias) ?? bySlackId.get(alias))
      .find((member) => member !== undefined);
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
  if (users.length) {
    const res = await slackApiCall<SlackApiResponse>(
      botToken,
      "conversations.invite",
      { channel: channelId, users: users.join(","), force: true },
      deps.slackWebClient,
    ).catch(swallowAs("persona slack invite", { ok: false, error: "request_failed" } as SlackApiResponse));
    const failedByUser = new Map<string, string>();
    for (const item of res.errors ?? []) {
      if (item.user && item.error && !INVITE_OK_ERRORS.has(item.error)) failedByUser.set(item.user, item.error);
    }
    if (res.ok === true || (res.error && INVITE_OK_ERRORS.has(res.error))) {
      for (const user of users) {
        const failed = failedByUser.get(user);
        if (failed) inviteErrors.push(failed);
        else invitedPrincipals.push(principalBySlackId.get(user)!);
      }
    } else if (failedByUser.size > 0) {
      for (const err of failedByUser.values()) inviteErrors.push(err);
    } else {
      for (let i = 0; i < users.length; i++) inviteErrors.push(res.error ?? "invite_failed");
    }
  }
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
    invited: invitedPrincipals.length,
    principals: invitedPrincipals,
    ...(parts.length ? { warning: `Channel created, but ${parts.join("; ")}.` } : {}),
  };
}

export async function provisionPersonaSlackChannel(
  deps: PersonaSlackDeps,
  principalId: string,
  body: Record<string, unknown>,
  access: readonly PersonaAccessEntry[],
  slack: Record<string, unknown>,
): Promise<ProvisionSlackResult> {
  const hasCreate = slack.createChannel !== undefined;
  const hasExisting = slack.channelId !== undefined;
  if (hasExisting) {
    if (typeof slack.channelId !== "string" || !slack.channelId.trim() || slack.channelId.includes(":"))
      return { ok: false, status: 400, error: "invalid", message: "slack.channelId must be a Slack channel id" };
    const channelId = slack.channelId.trim();
    const [byId, isMember] = await Promise.all([
      deps.directory.channelsByIds(deps.tenant, [channelId]),
      deps.channelMember(channelId, principalId),
    ]);
    const channel = byId.get(channelId);
    if (!channel || !isMember)
      return {
        ok: false,
        status: 403,
        error: "forbidden",
        message: "You must be a member of that Slack channel to link it.",
      };
    const channelScope = scopeId("channel", channelId);
    if ((await deps.personas.pinnedIn([channelScope])).has(channelScope))
      return {
        ok: false,
        status: 400,
        error: "invalid",
        message: `${channelScope} already has another persona pinned; unpin it there first`,
      };
    const created = await deps.personas.create(principalId, {
      ...body,
      access: mergePinnedChannel(access, channelScope),
    });
    if (created.status !== "ok") return { ok: false, personaResult: created };
    return {
      ok: true,
      persona: created.value,
      slackChannel: { channelId: channel.channelId, name: channel.name, isPrivate: channel.isPrivate === true },
    };
  }

  const spec = hasCreate ? slack.createChannel : undefined;
  if (!spec || typeof spec !== "object" || Array.isArray(spec) || typeof (spec as { name?: unknown }).name !== "string")
    return { ok: false, status: 400, error: "invalid", message: "slack.createChannel.name must be a string" };
  const rawPrivate = (spec as { isPrivate?: unknown }).isPrivate;
  if (rawPrivate !== undefined && typeof rawPrivate !== "boolean")
    return { ok: false, status: 400, error: "invalid", message: "slack.createChannel.isPrivate must be a boolean" };
  const channelName = slackChannelSlug((spec as { name: string }).name);
  if (!channelName)
    return { ok: false, status: 400, error: "invalid", message: "Slack channel name must contain letters or digits" };
  const botToken = await workspaceSlackBotToken(deps);
  if (!botToken)
    return {
      ok: false,
      status: 400,
      error: "slack_not_configured",
      message: "Slack is not configured on this workspace.",
    };
  const isPrivate = rawPrivate ?? true;
  const createdChannel = await slackApiCall<SlackApiResponse>(
    botToken,
    "conversations.create",
    { name: channelName, is_private: isPrivate },
    deps.slackWebClient,
  );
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
  const archiveOrphan = () =>
    slackApiCall(botToken, "conversations.archive", { channel: createdId }, deps.slackWebClient).catch(
      swallowAs("persona create: rollback archive slack channel", null),
    );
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
    await archiveOrphan();
    return { ok: false, personaResult: created };
  }
  const invite = await inviteAccessToSlackChannel(deps, botToken, createdId, access);
  const roster = invite.principals.map((pid) => ({ channelId: createdId, principalId: pid }));
  await deps
    .upsertChannels(
      [{ channelId: createdId, name: createdName, isPrivate: createdPrivate }],
      roster,
      Date.now(),
      [createdId],
      [],
      true,
    )
    .catch(swallowAs("persona create: directory upsert channel", false));
  return {
    ok: true,
    persona: created.value,
    slackChannel: { channelId: createdId, name: createdName, isPrivate: createdPrivate, invited: invite.invited },
    ...(invite.warning ? { slackWarning: invite.warning } : {}),
  };
}
