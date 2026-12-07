import { isPrincipalType, PRINCIPAL_TYPES, parseScopeId, scopeId, scopeLabel, personalScope } from "../../types.ts";
import type { DirectoryMember } from "../../directory/directory-store.ts";
import { canonicalPerson } from "../../directory/person.ts";
import { isUuid } from "../../directory/person-refs.ts";
import { cleanDisplayName, type UserRecord } from "../../identity/user-store.ts";
import { personLabel, UNKNOWN_PERSON } from "../../identity/person-names.ts";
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
    workspaceUrl?: unknown;
    appIconUrl?: unknown;
    membersSyncedAt?: unknown;
    channelsSyncedAt?: unknown;
    partialChannels?: unknown;
    groupsSyncedAt?: unknown;
  };
  if (!Array.isArray(b.members) && !Array.isArray(b.channels) && !Array.isArray(b.groupMembers)) {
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
    const channels = b.channels.filter(
      (c): c is { channelId: string; name: string; isPrivate?: boolean; isExternal?: boolean } =>
        isObj(c) && typeof c.channelId === "string" && typeof c.name === "string",
    );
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
  if (Array.isArray(b.groupMembers)) {
    const groupMembers = b.groupMembers.filter(
      (m): m is { groupId: string; principalId: string } =>
        isObj(m) && typeof m.groupId === "string" && typeof m.principalId === "string",
    );
    const groupIds = Array.isArray(b.groupIds)
      ? b.groupIds.filter((groupId): groupId is string => typeof groupId === "string")
      : undefined;
    const groupRosterIds = Array.isArray(b.groupRosterIds)
      ? b.groupRosterIds.filter((groupId): groupId is string => typeof groupId === "string")
      : undefined;
    const observed = Array.isArray(b.groupObservedIds)
      ? b.groupObservedIds.filter((id): id is string => typeof id === "string")
      : undefined;
    await app.upsertGroups(groupMembers, numOrUndef(b.groupsSyncedAt), groupIds, groupRosterIds, observed);
    groupMemberCount = groupMembers.length;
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

async function audienceChannels(ctx: Pick<ApiCtx, "app" | "capability">, viewer: string) {
  const { inOwnPrivate, roomScope } = selfReadAudience(ctx.capability, viewer);
  return (await ctx.app.directoryChannelsFor(viewer)).filter(
    (channel) => inOwnPrivate || !channel.isPrivate || scopeId("channel", channel.channelId) === roomScope,
  );
}

async function channelsFor(ctx: ApiCtx): Promise<void> {
  const access = resolveSelfRead(ctx, { botMessage: "bot turns cannot list channels" });
  if (!access) return;
  const { principalId } = access;
  const typed = (ctx.url.searchParams.get("q") ?? "").trim().toLowerCase();
  const term = typed.startsWith("#") ? typed.slice(1) : typed;
  const rank = (name: string) => {
    const lower = name.toLowerCase();
    if (lower === term) return 0;
    return lower.startsWith(term) ? 1 : 2;
  };
  const channels = (await audienceChannels(ctx, principalId))
    .filter((channel) => channel.name.toLowerCase().includes(term))
    .sort((a, b) => rank(a.name) - rank(b.name) || Number(a.name > b.name) - Number(a.name < b.name))
    .map((channel) => ({
      scopeId: `channel:${channel.channelId}`,
      channelId: channel.channelId,
      name: channel.name,
      isPrivate: channel.isPrivate === true,
    }));
  return sendJson(ctx.res, 200, { channels });
}

type ScopeLabelCtx = Pick<ApiCtx, "app" | "capability"> & Partial<Pick<ApiCtx, "deps">>;

async function refreshUnresolvedPersonalScopes(ctx: ScopeLabelCtx, scopes: readonly string[]): Promise<void> {
  if (!ctx.deps?.identity?.refresh) return;
  const needsRefresh = scopes.some((scope) => {
    const parsed = parseScopeId(scope);
    return parsed.kind === "personal" && isUuid(parsed.ref);
  });
  if (needsRefresh) await ctx.deps.identity.refresh().catch(swallowAs("scope labels: refresh identity", undefined));
}

export async function resolvePersonalScopeNames(
  ctx: ScopeLabelCtx,
  scopes: readonly string[],
): Promise<Map<string, { ref: string; name?: string }>> {
  const unique = [...new Set(scopes)].filter((scope) => scope.startsWith("personal:"));
  if (!unique.length) return new Map();
  await refreshUnresolvedPersonalScopes(ctx, unique);
  const parsed = unique.map((scope) => [scope, parseScopeId(scope).ref] as const);
  const refs = [...new Set(parsed.map(([, ref]) => ref).filter(Boolean))];
  const [members, users] = await Promise.all([
    refs.length && ctx.app?.directoryMembersFor
      ? ctx.app
          .directoryMembersFor(refs)
          .catch(swallowAs("scope names: directory lookup", new Map<string, DirectoryMember>()))
      : Promise.resolve(new Map<string, DirectoryMember>()),
    refs.length && ctx.deps?.users?.resolve
      ? ctx.deps.users.resolve(refs).catch(swallowAs("scope names: user lookup", new Map<string, UserRecord>()))
      : Promise.resolve(new Map<string, UserRecord>()),
  ]);
  const resolved = new Map<string, { ref: string; name?: string }>();
  for (const [scope, ref] of parsed) {
    const label = personLabel(ref, { displayName: members.get(ref)?.displayName, user: users.get(ref) });
    const name = label && label !== ref && label !== UNKNOWN_PERSON ? label : undefined;
    resolved.set(scope, { ref, ...(name ? { name } : {}) });
  }
  return resolved;
}

export async function viewerScopeLabels(
  ctx: ScopeLabelCtx,
  viewer: string | undefined,
  scopes: string[],
): Promise<{ labels: Record<string, string>; names: Record<string, string> }> {
  const [personal, visible] = await Promise.all([
    resolvePersonalScopeNames(ctx, scopes),
    viewer && scopes.some((scope) => scope.startsWith("channel:"))
      ? audienceChannels(ctx, viewer).catch(swallowAs("scope labels: channel names", []))
      : Promise.resolve([]),
  ]);
  const labels: Record<string, string> = {};
  const names: Record<string, string> = {};
  for (const scope of scopes) {
    if (scope.startsWith("channel:")) continue;
    labels[scope] = scopeLabel(scope);
    const name = personal.get(scope)?.name;
    if (name) names[scope] = name;
  }
  for (const channel of visible) {
    const scope = scopeId("channel", channel.channelId);
    if (scopes.includes(scope)) labels[scope] = `#${channel.name}`;
  }
  return { labels, names };
}

async function scopeLabels(ctx: ApiCtx): Promise<void> {
  const viewer = personalCapability(ctx)?.actorId;
  const { labels, names } = await viewerScopeLabels(ctx, viewer, ctx.url.searchParams.getAll("scope"));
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
  { method: "GET", path: "/v1/scope-labels", browser: true, actor: "person", auth: "either", handle: scopeLabels },
  ...withActor("system", [
    { method: "POST", path: "/v1/principals/:id/deactivate", auth: "source", handle: deactivatePrincipal },
    { method: "POST", path: "/v1/principals/:id/reactivate", auth: "source", handle: reactivatePrincipal },
    { method: "POST", path: "/v1/directory", auth: "source", handle: pushDirectory },
  ]),
];
