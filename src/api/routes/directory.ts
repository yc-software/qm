import { isPrincipalType, PRINCIPAL_TYPES, scopeId, scopeLabel, personalScope } from "../../types.ts";
import type { DirectoryMember } from "../../directory/directory-store.ts";
import { canonicalPerson } from "../../directory/person.ts";
import { cleanDisplayName } from "../../identity/user-store.ts";
import { personLabel, resolvePersonalScopes } from "../../identity/person-names.ts";
import { sendJson } from "../http.ts";
import { audit, isObj, orgScope, personalCapability, resolveSelfRead } from "./shared.ts";
import { swallowAs } from "../../util/errors.ts";
import { selfReadAudience } from "../../auth/self-read-audience.ts";
import { tenantOf, withActor, type ApiCtx, type Route } from "./route.ts";
import { trimTrailingSlashes } from "../../util/text.ts";

const numOrUndef = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

async function deactivatePrincipal(ctx: ApiCtx): Promise<void> {
  const { res, deps } = ctx;
  const id = ctx.params.id!;
  if (!id) return sendJson(res, 404, { error: "not_found" });
  await deps.identity.deactivate(id);
  audit(ctx, { principalId: id, action: "principal.deactivate", resource: "principal", scopeLabel: orgScope(deps) });
  return sendJson(res, 200, { ok: true, principalId: id, active: false });
}

async function reactivatePrincipal(ctx: ApiCtx): Promise<void> {
  const { res, deps } = ctx;
  const id = ctx.params.id!;
  if (!id) return sendJson(res, 404, { error: "not_found" });
  await deps.identity.reactivate(id);
  audit(ctx, { principalId: id, action: "principal.reactivate", resource: "principal", scopeLabel: orgScope(deps) });
  return sendJson(res, 200, { ok: true, principalId: id, active: true });
}

async function canonicalPrincipal(ctx: ApiCtx): Promise<void> {
  const { res, deps } = ctx;
  const id = ctx.params.id!;
  if (!id) return sendJson(res, 404, { error: "not_found" });
  await deps.identity.refresh();
  const canonicalId = canonicalPerson(id);
  const user = await deps.users.get(canonicalId);
  const label = personLabel(canonicalId, { user });
  return sendJson(res, 200, {
    principalId: id,
    canonicalId,
    ...(label !== canonicalId ? { displayName: label } : {}),
    ...(user?.displayName ? { storedName: user.displayName } : {}),
  });
}

async function recordProfile(ctx: ApiCtx): Promise<void> {
  const { res, deps } = ctx;
  const b = isObj(ctx.body) ? ctx.body : {};
  const principalId = typeof b.principalId === "string" ? b.principalId.trim() : "";
  const displayName = cleanDisplayName(b.displayName);
  if (!principalId || !displayName)
    return sendJson(res, 400, { error: "bad_request", message: "principalId and displayName required" });
  const changed = await deps.users.setDisplayName(canonicalPerson(principalId), displayName);
  return sendJson(res, 200, { ok: true, changed });
}

async function pushDirectory(ctx: ApiCtx): Promise<void> {
  const { res, app, body } = ctx;
  const b = body as {
    members?: unknown;
    channels?: unknown;
    channelMembers?: unknown;
    channelRosterIds?: unknown;
    channelRevocations?: unknown;
    groupMembers?: unknown;
    groupIds?: unknown;
    groupRosterIds?: unknown;
    groupObservedIds?: unknown;
    groupExternalIds?: unknown;
    workspaceUrl?: unknown;
    appIconUrl?: unknown;
    membersSyncedAt?: unknown;
    channelsSyncedAt?: unknown;
    partialChannels?: unknown;
    groupsSyncedAt?: unknown;
  };
  if (
    !Array.isArray(b.members) &&
    !Array.isArray(b.channels) &&
    !Array.isArray(b.groupMembers) &&
    !Array.isArray(b.groupIds) &&
    !Array.isArray(b.groupExternalIds)
  ) {
    return sendJson(res, 400, {
      error: "bad_request",
      message: "members[], channels[], and/or groupMembers[] required",
    });
  }
  if (
    b.partialChannels !== undefined &&
    (typeof b.partialChannels !== "boolean" ||
      (b.partialChannels &&
        (!Array.isArray(b.channels) ||
          !Array.isArray(b.channelMembers) ||
          numOrUndef(b.channelsSyncedAt) === undefined)))
  ) {
    return sendJson(res, 400, {
      error: "bad_request",
      message: "partial channels require channels[], channelMembers[] and channelsSyncedAt",
    });
  }
  if (Array.isArray(b.members) && b.members.some((m) => isObj(m) && !isPrincipalType(m.type))) {
    return sendJson(res, 400, {
      error: "bad_request",
      message: `member type must be one of: ${PRINCIPAL_TYPES.join(", ")}`,
    });
  }
  const workspaceUrl = typeof b.workspaceUrl === "string" ? trimTrailingSlashes(b.workspaceUrl) : "";
  if (/^https:\/\/[^\s/]+$/.test(workspaceUrl))
    await app.setDirectoryWorkspace({
      workspaceUrl,
      appIconUrl: typeof b.appIconUrl === "string" ? b.appIconUrl : null,
    });
  let memberCount: number | undefined;
  if (Array.isArray(b.members)) {
    const members = b.members
      .filter(
        (m): m is DirectoryMember =>
          isObj(m) && typeof m.principalId === "string" && typeof m.displayName === "string" && isPrincipalType(m.type),
      )
      .map((m) => ({
        principalId: m.principalId,
        displayName: m.displayName,
        type: m.type,
        ...(typeof m.slackId === "string" && m.slackId ? { slackId: m.slackId } : {}),
        ...(typeof m.avatarUrl === "string" && m.avatarUrl.startsWith("https://") ? { avatarUrl: m.avatarUrl } : {}),
        ...(typeof m.isBot === "boolean" ? { isBot: m.isBot } : {}),
      }));
    await app.upsertDirectory(members, numOrUndef(b.membersSyncedAt));
    memberCount = members.length;
  }
  let channelCount: number | undefined;
  if (Array.isArray(b.channels)) {
    const channels = b.channels
      .filter(
        (c): c is Record<string, unknown> => isObj(c) && typeof c.channelId === "string" && typeof c.name === "string",
      )
      .map((c) => ({
        channelId: c.channelId as string,
        name: c.name as string,
        ...(typeof c.isPrivate === "boolean" ? { isPrivate: c.isPrivate } : {}),
        ...(typeof c.isExternal === "boolean" ? { isExternal: c.isExternal } : {}),
        ...(c.hasConfirmedExternal === true ? { hasConfirmedExternal: true } : {}),
      }));
    const channelMembers = Array.isArray(b.channelMembers)
      ? b.channelMembers.filter(
          (m): m is { channelId: string; principalId: string } =>
            isObj(m) && typeof m.channelId === "string" && typeof m.principalId === "string",
        )
      : undefined;
    const channelRosterIds = Array.isArray(b.channelRosterIds)
      ? b.channelRosterIds.filter((channelId): channelId is string => typeof channelId === "string")
      : undefined;
    const channelRevocations = Array.isArray(b.channelRevocations)
      ? b.channelRevocations.filter(
          (m): m is { channelId: string; principalId: string } =>
            isObj(m) && typeof m.channelId === "string" && typeof m.principalId === "string",
        )
      : undefined;
    const applied = await app.upsertChannels(
      channels,
      channelMembers,
      numOrUndef(b.channelsSyncedAt),
      channelRosterIds,
      channelRevocations,
      b.partialChannels === true,
    );
    if (b.partialChannels && !applied) return sendJson(res, 409, { error: "stale_directory_observation" });
    channelCount = channels.length;
  }
  let groupMemberCount: number | undefined;
  if (Array.isArray(b.groupMembers) || Array.isArray(b.groupIds)) {
    const groupMembers = Array.isArray(b.groupMembers)
      ? b.groupMembers.filter(
          (m): m is { groupId: string; principalId: string } =>
            isObj(m) && typeof m.groupId === "string" && typeof m.principalId === "string",
        )
      : [];
    const groupIds = Array.isArray(b.groupIds)
      ? b.groupIds.filter((groupId): groupId is string => typeof groupId === "string")
      : undefined;
    const groupRosterIds = Array.isArray(b.groupRosterIds)
      ? b.groupRosterIds.filter((groupId): groupId is string => typeof groupId === "string")
      : undefined;
    const observed = Array.isArray(b.groupObservedIds)
      ? b.groupObservedIds.filter((id): id is string => typeof id === "string")
      : undefined;
    const groupExternalIds = Array.isArray(b.groupExternalIds)
      ? b.groupExternalIds.filter((id): id is string => typeof id === "string")
      : undefined;
    await app.upsertGroups(
      groupMembers,
      numOrUndef(b.groupsSyncedAt),
      groupIds,
      groupRosterIds,
      observed,
      groupExternalIds,
    );
    groupMemberCount = groupMembers.length;
  } else if (Array.isArray(b.groupExternalIds)) {
    const syncedAt = numOrUndef(b.groupsSyncedAt) ?? Date.now();
    const groupExternalIds = b.groupExternalIds.filter((id): id is string => typeof id === "string" && id.length > 0);
    for (const groupId of groupExternalIds) await app.registerGroupRoster(groupId, undefined, syncedAt, true);
    groupMemberCount = 0;
  }
  return sendJson(res, 200, {
    ok: true,
    ...(memberCount !== undefined ? { members: memberCount } : {}),
    ...(channelCount !== undefined ? { channels: channelCount } : {}),
    ...(groupMemberCount !== undefined ? { groupMembers: groupMemberCount } : {}),
  });
}

async function directoryMeta(ctx: ApiCtx): Promise<void> {
  const { res, app } = ctx;
  return sendJson(res, 200, await app.directoryMeta());
}

const SLACK_ID_RE = /^[UW][A-Z0-9]{8,}$/;
async function resolveDirectory(ctx: ApiCtx): Promise<void> {
  const { res, app, url } = ctx;
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 80);
  if (!q) return sendJson(res, 400, { error: "bad_request", message: "q (a name to resolve) required" });
  const r = await app.resolveRecipient(q);
  let found: DirectoryMember[] = [];
  if (r.kind === "one") found = [r.member];
  else if (r.kind === "ambiguous") found = r.candidates;
  const matches = found.map((m) => {
    const slackId = m.slackId ?? (SLACK_ID_RE.test(m.principalId) ? m.principalId : undefined);
    const scopeId = personalScope(m.principalId);
    return slackId ? { ...m, slackId, scopeId } : { ...m, scopeId };
  });
  return sendJson(res, 200, { matches });
}

async function suggestedPeople(ctx: ApiCtx): Promise<void> {
  const viewer = personalCapability(ctx)?.actorId;
  if (!viewer) return sendJson(ctx.res, 400, { error: "bad_request", message: "a person is required" });
  const limit = Number(ctx.url.searchParams.get("limit"));
  if (!Number.isSafeInteger(limit) || limit < 1)
    return sendJson(ctx.res, 400, { error: "bad_request", message: "limit must be a positive integer" });
  const people = await ctx.app.suggestedPeople(tenantOf(ctx), viewer, limit);
  return sendJson(ctx.res, 200, {
    matches: people.map((member) => ({ ...member, scopeId: personalScope(member.principalId) })),
  });
}

async function audienceChannels(
  ctx: Pick<ApiCtx, "app" | "capability">,
  viewer: string,
  channelIds?: readonly string[],
) {
  const audience = selfReadAudience(ctx.capability, viewer);
  return (await ctx.app.directoryChannelsFor(viewer, channelIds)).filter(
    (channel) =>
      audience.inOwnPrivate || !channel.isPrivate || scopeId("channel", channel.channelId) === audience.roomScope,
  );
}

function rankMatch(name: string, term: string): number {
  const lower = name.toLowerCase();
  if (lower === term) return 0;
  return lower.startsWith(term) ? 1 : 2;
}

async function channelsFor(ctx: ApiCtx): Promise<void> {
  const access = resolveSelfRead(ctx, { botMessage: "bot turns cannot list channels" });
  if (!access) return;
  const { principalId } = access;
  const typed = (ctx.url.searchParams.get("q") ?? "").trim().toLowerCase();
  const term = typed.startsWith("#") ? typed.slice(1) : typed;
  let visible = (await audienceChannels(ctx, principalId)).filter((channel) =>
    channel.name.toLowerCase().includes(term),
  );
  if (ctx.url.searchParams.get("member") === "1" && visible.length) {
    const memberships = await ctx.app.channelMemberships(
      visible.map((channel) => channel.channelId),
      principalId,
    );
    visible = visible.filter((channel) => memberships.get(channel.channelId)?.member === true);
  }
  const channels = visible
    .sort(
      (a, b) => rankMatch(a.name, term) - rankMatch(b.name, term) || Number(a.name > b.name) - Number(a.name < b.name),
    )
    .map((channel) => ({
      scopeId: `channel:${channel.channelId}`,
      channelId: channel.channelId,
      name: channel.name,
      isPrivate: channel.isPrivate === true,
    }));
  return sendJson(ctx.res, 200, { channels });
}

async function teamsFor(ctx: ApiCtx): Promise<void> {
  const access = resolveSelfRead(ctx, { botMessage: "bot turns cannot list teams" });
  if (!access) return;
  const tenant = tenantOf(ctx);
  let rows = (await ctx.deps.teams?.list(tenant)) ?? [];
  if (ctx.url.searchParams.get("member") === "1" && rows.length) {
    const memberIds = await ctx.deps.teams!.memberTeams(
      tenant,
      access.principalId,
      rows.map((team) => team.id),
    );
    rows = rows.filter((team) => memberIds.has(team.id));
  }
  const teams = rows
    .map((team) => ({
      id: team.id,
      scopeId: scopeId("team", team.id),
      name: team.name,
      memberCount: team.memberCount,
    }))
    .sort((a, b) => {
      const an = a.name.toLowerCase();
      const bn = b.name.toLowerCase();
      return Number(an > bn) - Number(an < bn) || Number(a.id > b.id) - Number(a.id < b.id);
    });
  return sendJson(ctx.res, 200, { teams });
}

export async function viewerScopeLabels(
  ctx: Pick<ApiCtx, "app" | "capability" | "deps" | "tenant">,
  viewer: string | undefined,
  scopes: string[],
): Promise<{ labels: Record<string, string>; names: Record<string, string> }> {
  const channelIds = viewer
    ? [
        ...new Set(
          scopes
            .filter((scope) => scope.startsWith("channel:"))
            .map((scope) => scope.slice("channel:".length))
            .filter(Boolean),
        ),
      ]
    : [];
  const teamIds = [
    ...new Set(
      scopes
        .filter((scope) => scope.startsWith("team:"))
        .map((scope) => scope.slice("team:".length))
        .filter(Boolean),
    ),
  ];
  const [resolvedPeople, visibleChannels, teamNames] = await Promise.all([
    resolvePersonalScopes({ users: ctx.deps.users, directory: ctx.deps.directory }, scopes),
    channelIds.length
      ? audienceChannels(ctx, viewer!, channelIds).catch(swallowAs("scope labels: channels", []))
      : Promise.resolve([]),
    ctx.deps.teams && teamIds.length
      ? ctx.deps.teams
          .namesByIds(tenantOf(ctx as ApiCtx), teamIds)
          .catch(swallowAs("scope labels: team names", new Map()))
      : Promise.resolve(new Map<string, string>()),
  ]);
  const labels: Record<string, string> = {};
  const names: Record<string, string> = {};
  for (const scope of scopes) {
    if (scope.startsWith("channel:")) continue;
    const info = resolvedPeople.get(scope);
    labels[scope] = info?.label ?? scopeLabel(scope);
    if (info?.name) names[scope] = info.name;
  }
  const requested = new Set(scopes);
  for (const channel of visibleChannels) {
    const scope = scopeId("channel", channel.channelId);
    if (requested.has(scope)) labels[scope] = channel.name.startsWith("#") ? channel.name : `#${channel.name}`;
  }
  for (const [id, name] of teamNames) {
    const scope = scopeId("team", id);
    if (requested.has(scope)) labels[scope] = name;
  }
  return { labels, names };
}

async function scopeLabels(ctx: ApiCtx): Promise<void> {
  if (ctx.capability?.botActor) return sendJson(ctx.res, 403, { error: "forbidden" });
  const viewer = personalCapability(ctx)?.actorId;
  const rawScopes = new URL(ctx.req.url ?? "/", "http://localhost").searchParams.getAll("scope");
  const { labels, names } = await viewerScopeLabels(ctx, viewer, rawScopes);
  return sendJson(ctx.res, 200, { labels, names });
}

async function channelMembership(ctx: ApiCtx): Promise<void> {
  return sendJson(ctx.res, 200, {
    member: await ctx.app.channelMember(ctx.params.channelId!, ctx.params.principalId!),
  });
}

export const directoryRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: "/v1/principals/:id/canonical", auth: "source", handle: canonicalPrincipal },
  { method: "POST", path: "/v1/principals/profile", actor: "body.principalId", auth: "source", handle: recordProfile },
  { method: "GET", path: "/v1/directory/meta", auth: "source", handle: directoryMeta },
  {
    method: "GET",
    path: "/v1/directory/channels",
    browser: true,
    actor: "query.principalId",
    auth: "either",
    handle: channelsFor,
  },
  {
    method: "GET",
    path: "/v1/directory/teams",
    browser: true,
    actor: "query.principalId",
    auth: "either",
    handle: teamsFor,
  },
  {
    method: "GET",
    path: "/v1/directory/channels/:channelId/members/:principalId",
    actor: "system",
    auth: "source",
    handle: channelMembership,
  },
  {
    method: "GET",
    path: "/v1/directory/resolve",
    browser: true,
    actor: "person",
    auth: "either",
    handle: resolveDirectory,
  },
  {
    method: "GET",
    path: "/v1/directory/suggested",
    browser: true,
    actor: "person",
    auth: "either",
    handle: suggestedPeople,
  },
  {
    method: "GET",
    path: "/v1/scope-labels",
    browser: true,
    actor: "person",
    auth: "either",
    internalAudience: true,
    handle: scopeLabels,
  },
  ...withActor("system", [
    { method: "POST", path: "/v1/principals/:id/deactivate", auth: "source", handle: deactivatePrincipal },
    { method: "POST", path: "/v1/principals/:id/reactivate", auth: "source", handle: reactivatePrincipal },
    { method: "POST", path: "/v1/directory", auth: "source", handle: pushDirectory },
  ]),
];
