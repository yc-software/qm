import { sendJson } from "../http.ts";
import { errMessage, swallowAs } from "../../util/errors.ts";
import { audit, isObj, isOrgAdmin, orgScope, requirePersonAuthority } from "./shared.ts";
import { tenantOf, withActor, type ApiCtx, type Route } from "./route.ts";
import { KeychainError } from "../../credentials/keychain.ts";
import { samePerson } from "../../directory/person.ts";
import { selfReadAudience } from "../../auth/self-read-audience.ts";
import { ownPersonaId, type PersonaResult } from "../../personas/persona-service.ts";
import { emojiImageUrl, type Icon } from "../../util/icon.ts";
import { resolveBranding } from "../../resolution/branding.ts";
import { provisionPersonaSlackChannel } from "../../personas/persona-slack-channel.ts";
import type { Cron } from "../../triggers/types.ts";
import { isOwnScopeBotWork } from "../../resolution/context-filter.ts";
import { sessionVisibleTo } from "../../sessions/session-rows.ts";
import { isSharedScope, isSystemActor, parseScopeId, scopeId, type ScopeId } from "../../types.ts";
import { actionApproved } from "../action-approval.ts";
import { viewerScopeLabels } from "./directory.ts";

function principalOf(ctx: ApiCtx, from: "query" | "body"): string | null {
  const body = isObj(ctx.body) && typeof ctx.body.principalId === "string" ? ctx.body.principalId : "";
  const raw = from === "query" ? (ctx.url.searchParams.get("principalId") ?? "") : body;
  const requested = raw.trim();
  if (ctx.capability) {
    if (requested && requested !== ctx.capability.actorId) {
      sendJson(ctx.res, 404, { error: "not_found" });
      return null;
    }
    return ctx.capability.actorId;
  }
  if (!requested) {
    sendJson(ctx.res, 400, { error: "bad_request", message: "principalId required" });
    return null;
  }
  return requested;
}

function respond<T>(ctx: ApiCtx, result: PersonaResult<T>, key: string | null, okStatus = 200): void {
  if (result.status === "ok") return sendJson(ctx.res, okStatus, key === null ? result.value : { [key]: result.value });
  if (result.status === "invalid") return sendJson(ctx.res, 400, { error: "invalid", message: result.message });
  if (result.status === "forbidden")
    return sendJson(ctx.res, 403, { error: "forbidden", message: "your role on this persona does not allow that" });
  return sendJson(ctx.res, 404, { error: "not_found" });
}

function service(ctx: ApiCtx) {
  if (!ctx.app.personas) sendJson(ctx.res, 503, { error: "personas unavailable" });
  return ctx.app.personas;
}

interface PersonaReadScope {
  inOwnPrivate: boolean;
  internalRoom: boolean;
  roomScope?: ScopeId;
  onlyScopes?: ScopeId[];
}

function requirePersonaManagement(ctx: ApiCtx, principalId: string): boolean {
  if (!ctx.capability) return true;
  if (!requirePersonAuthority(ctx)) return false;
  if (!selfReadAudience(ctx.capability, principalId).inOwnPrivate) {
    sendJson(ctx.res, 403, {
      error: "forbidden",
      message: "managing personas requires your own private conversation or the web app",
    });
    return false;
  }
  return true;
}

async function resolvePersonaReadScope(ctx: ApiCtx, principalId: string): Promise<PersonaReadScope> {
  if (!ctx.capability) return { inOwnPrivate: true, internalRoom: false };
  const audience = selfReadAudience(ctx.capability, principalId);
  if (audience.inOwnPrivate && ctx.capability.botActor !== true) return { inOwnPrivate: true, internalRoom: false };
  const roomScope = audience.roomScope;
  if (!roomScope) return { inOwnPrivate: false, internalRoom: false, onlyScopes: [] };
  const ownId = ownPersonaId(principalId);
  const ownBot = ownId ? scopeId("persona", ownId) : undefined;
  const ownSystem = ownBot && scopeId("personal", principalId);
  if (ownBot && (roomScope === ownBot || roomScope === ownSystem)) {
    const ownTurnScope = ctx.capability.scopeId === ownBot || ctx.capability.scopeId === ownSystem;
    if (!ownTurnScope || !(await ctx.app.authorizesAudienceScope(ctx.capability, ctx.capability.scopeId))) {
      return { inOwnPrivate: false, internalRoom: false, roomScope, onlyScopes: [] };
    }
    return {
      inOwnPrivate: false,
      internalRoom: audience.internalRoom || roomScope === ownSystem,
      roomScope: ownBot,
      onlyScopes: [ownBot],
    };
  }
  if (!isSharedScope(roomScope)) return { inOwnPrivate: false, internalRoom: false, onlyScopes: [] };
  if (!(await ctx.app.authorizesAudienceScope(ctx.capability, roomScope))) {
    return { inOwnPrivate: false, internalRoom: false, roomScope, onlyScopes: [] };
  }
  const { internalRoom } = await ctx.app.roomAudience(ctx.capability);
  const onlyScopes: ScopeId[] = [roomScope];
  if (internalRoom && !isSystemActor(principalId) && ctx.capability.botActor !== true) {
    onlyScopes.push(orgScope(ctx.deps));
  }
  return { inOwnPrivate: false, internalRoom, roomScope, onlyScopes };
}

async function listPersonas(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "query");
  if (!personas || !principalId) return;
  const scope = await resolvePersonaReadScope(ctx, principalId);
  const result = await personas.list(principalId, scope.onlyScopes);
  if (result.status !== "ok") return respond(ctx, result, "personas");
  const viewer = ctx.capability ?? { actorId: principalId };
  const visibleIds = new Set(result.value.map((persona) => persona.id));
  const [crons, pinned] = await Promise.all([
    cronsByPersona(ctx, personas, principalId, scope, visibleIds),
    ctx.app.listScopePinsBatch(
      tenantOf(ctx),
      result.value.map((persona) => scopeId("persona", persona.id)),
      viewer,
    ),
  ]);
  const value = result.value.map((persona) => ({
    ...persona,
    crons: crons.get(persona.id) ?? [],
    pinnedSessions: pinned.get(scopeId("persona", persona.id)) ?? [],
  }));
  respond(ctx, { status: "ok", value }, "personas");
}

async function getPersona(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "query");
  if (!personas || !principalId) return;
  const scope = await resolvePersonaReadScope(ctx, principalId);
  const result = await personas.detail(principalId, ctx.params.id!, scope.onlyScopes);
  if (result.status !== "ok") return respond(ctx, result, "persona");
  const home = scopeId("persona", result.value.id);
  const viewer = ctx.capability ?? { actorId: principalId };
  const [access, visibleSkills, cronsMap, pinnedMap, memoryPages] = await Promise.all([
    labelPersonaAccess(ctx, principalId, result.value.access),
    ctx.app.listVisibleSkills(principalId, isOwnScopeBotWork(ctx.capability)),
    cronsByPersona(ctx, personas, principalId, scope, new Set([result.value.id])),
    ctx.app.listScopePinsBatch(tenantOf(ctx), [home], viewer),
    ctx.deps.featureFlags.enabled("bot_memory", home),
  ]);
  const skills = visibleSkills
    .flatMap((row) => row.shadowed.concat(row.skill ?? []))
    .filter((skill) => skill.scopeId === home)
    .map((skill) => ({ id: skill.id, name: skill.manifest.name, description: skill.manifest.description }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const crons = cronsMap.get(result.value.id) ?? [];
  const pinnedSessions = pinnedMap.get(home) ?? [];
  respond(
    ctx,
    {
      status: "ok",
      value: { ...result.value, access, skills, crons, pinnedSessions, ...(memoryPages ? { memoryPages } : {}) },
    },
    "persona",
  );
}

async function cronsByPersona(
  ctx: ApiCtx,
  personas: NonNullable<ApiCtx["app"]["personas"]>,
  principalId: string,
  scope: PersonaReadScope,
  visiblePersonaIds: ReadonlySet<string>,
): Promise<Map<string, PersonaCron[]>> {
  if (!scope.inOwnPrivate && (!scope.internalRoom || ctx.capability?.botActor === true)) return new Map();
  const { owned, visible } = await ctx.app.listCronsForViewer(principalId);
  const crons = [...new Map([...owned, ...visible].map((c) => [c.id, c])).values()].filter((c) => {
    if (c.archived) return false;
    if (scope.inOwnPrivate) return true;
    if (c.ownerScopeId === scope.roomScope) return true;
    const owner = parseScopeId(c.ownerScopeId);
    return owner.kind === "persona" && visiblePersonaIds.has(owner.ref);
  });
  const refsOf = (c: Cron) => [...new Set([c.destination?.target, c.sessionRef])].filter((ref) => ref !== undefined);
  const [pinned, threads] = await Promise.all([
    personas.pinnedIn([...new Set(crons.map((c) => c.ownerScopeId))]),
    ctx.deps.sessions.personasOfThreads([...new Set(crons.flatMap(refsOf))]),
  ]);
  const byPersona = new Map<string, PersonaCron[]>();
  for (const c of crons) {
    const owner = parseScopeId(c.ownerScopeId);
    const ids = new Set([
      ...(owner.kind === "persona" ? [owner.ref] : []),
      ...(pinned.has(c.ownerScopeId) ? [pinned.get(c.ownerScopeId)!] : []),
      ...refsOf(c).flatMap((ref) => [...(threads.get(ref) ?? [])]),
    ]);
    const { id, title, action, message, schedule, enabled, createdAt, nextFireAt, lastFiredAt, lastFireNote } = c;
    const view = { id, title, action, message, schedule, enabled, createdAt, nextFireAt, lastFiredAt, lastFireNote };
    for (const personaId of ids) byPersona.set(personaId, [...(byPersona.get(personaId) ?? []), view]);
  }
  return byPersona;
}

type PersonaCron = Pick<
  Cron,
  | "id"
  | "title"
  | "action"
  | "message"
  | "schedule"
  | "enabled"
  | "createdAt"
  | "nextFireAt"
  | "lastFiredAt"
  | "lastFireNote"
>;

async function labelPersonaAccess<T extends { scopeId: string }>(
  ctx: ApiCtx,
  viewer: string,
  grants: readonly T[],
): Promise<Array<T & { label: string | undefined }>> {
  const { labels, names } = await viewerScopeLabels(
    ctx,
    viewer,
    grants.map((grant) => grant.scopeId),
  );
  return grants.map((grant) => {
    const { kind } = parseScopeId(grant.scopeId);
    if (kind === "channel") return { ...grant, label: labels[grant.scopeId] };
    if (kind === "team")
      return { ...grant, label: labels[grant.scopeId] !== grant.scopeId ? labels[grant.scopeId] : undefined };
    if (kind === "personal") return { ...grant, label: names[grant.scopeId] };
    return { ...grant, label: undefined };
  });
}

async function requirePinnedScopeMembership(
  ctx: ApiCtx,
  principalId: string,
  access: ReadonlyArray<{ scopeId: ScopeId; pinned?: boolean }>,
  alreadyPinned?: ReadonlySet<string>,
): Promise<boolean> {
  const channelIds: string[] = [];
  const groupScopes: ScopeId[] = [];
  for (const entry of access) {
    if (entry.pinned !== true || alreadyPinned?.has(entry.scopeId)) continue;
    const parsed = parseScopeId(entry.scopeId);
    if (parsed.kind === "channel" && parsed.ref) channelIds.push(parsed.ref);
    else if (parsed.kind === "group" && parsed.ref) groupScopes.push(entry.scopeId);
  }
  if (!channelIds.length && !groupScopes.length) return true;
  const [byId, memberships, groupAllowed] = await Promise.all([
    channelIds.length ? ctx.deps.directory.channelsByIds(tenantOf(ctx), channelIds) : Promise.resolve(new Map()),
    channelIds.length ? ctx.app.channelMemberships(channelIds, principalId) : Promise.resolve(new Map()),
    groupScopes.length ? ctx.app.belongsToScopes(tenantOf(ctx), principalId, groupScopes) : Promise.resolve(new Map()),
  ]);
  const badChannel = channelIds.some(
    (channelId) => !byId.has(channelId) || memberships.get(channelId)?.member !== true,
  );
  const badGroup = groupScopes.some((scope) => groupAllowed.get(scope) !== true);
  if (badChannel || badGroup) {
    sendJson(ctx.res, 403, {
      error: "forbidden",
      message: badGroup
        ? "You must be a member of that group to link it."
        : "You must be a member of that Slack channel to link it.",
    });
    return false;
  }
  return true;
}

async function credentialExposureWarning(
  ctx: ApiCtx,
  principalId: string,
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
  const publicChannels: string[] = [];
  const externalChannels: string[] = [];
  const unknownChannels: string[] = [];
  if (channelRefs.length) {
    const visible = await ctx.app
      .directoryChannelsFor(principalId, channelRefs)
      .catch(swallowAs("credential guard: channels", []));
    const byId = new Map(visible.map((ch) => [ch.channelId, ch]));
    for (const ref of channelRefs) {
      const ch = byId.get(ref);
      if (!ch) {
        unknownChannels.push(`#${ref}`);
        continue;
      }
      const label = `#${ch.name || ref}`;
      if (ch.isExternal === true) externalChannels.push(label);
      if (ch.isPrivate !== true) publicChannels.push(label);
    }
  }
  if (!hasOrg && !publicChannels.length && !externalChannels.length && !unknownChannels.length) return null;
  const branding = await resolveBranding(ctx.deps.config, orgScope(ctx.deps), ctx.deps.brandingDefault);
  const org = branding.orgName?.trim() || "your organization";
  const fmt = new Intl.ListFormat("en", { type: "conjunction" });
  const uniqueServices = [...new Set(services)];
  const ownerPrefix = allOwn ? "your" : "the attached";
  const credPhrase = `${ownerPrefix} ${fmt.format(uniqueServices)} ${uniqueServices.length === 1 ? "credential" : "credentials"}`;
  if (!hasOrg && !externalChannels.length && !unknownChannels.length)
    return `Anyone in ${org} can join ${fmt.format(publicChannels)} and use ${credPhrase} through ${botName}.`;
  const audiences: string[] = [];
  if (hasOrg) audiences.push(`anyone in ${org}`);
  else if (publicChannels.length) audiences.push(`anyone in ${org} who joins ${fmt.format(publicChannels)}`);
  if (externalChannels.length) audiences.push(`people outside ${org} in ${fmt.format(externalChannels)}`);
  if (unknownChannels.length)
    audiences.push(
      `members of unverified ${unknownChannels.length === 1 ? "channel" : "channels"} ${fmt.format(unknownChannels)}`,
    );
  const summary = fmt.format(audiences);
  return `${summary[0]!.toUpperCase()}${summary.slice(1)} can use ${credPhrase} through ${botName}.`;
}

async function createPersona(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "body");
  if (!personas || !principalId || !requirePersonaManagement(ctx, principalId)) return;
  const body = isObj(ctx.body) ? ctx.body : {};
  const slack = body.slack;
  const hasSharedSetup = body.access !== undefined || slack !== undefined;
  if (!hasSharedSetup) return respond(ctx, await personas.create(principalId, ctx.body), "persona", 201);
  if (slack !== undefined && (!isObj(slack) || slack.createChannel === undefined))
    return sendJson(ctx.res, 400, { error: "invalid", message: "slack.createChannel is required" });

  const checked = await personas.validateCreate(principalId, body);
  if (checked.status !== "ok") return respond(ctx, checked, "persona");
  if (!(await requirePinnedScopeMembership(ctx, principalId, checked.value.access))) return;
  if (slack === undefined) return respond(ctx, await personas.create(principalId, ctx.body), "persona", 201);

  const provisioned = await provisionPersonaSlackChannel(
    {
      tenant: tenantOf(ctx),
      personas,
      slackInstallation: ctx.deps.slackInstallation,
      ...(ctx.deps.slackEnvBotToken ? { slackEnvBotToken: ctx.deps.slackEnvBotToken } : {}),
      ...(ctx.deps.slackEnvTenant ? { slackEnvTenant: ctx.deps.slackEnvTenant } : {}),
      ...(ctx.deps.slackWebClient ? { slackWebClient: ctx.deps.slackWebClient } : {}),
      ...(ctx.deps.teams ? { teams: ctx.deps.teams } : {}),
      isActive: (id) => ctx.deps.identity.isInternal(ctx.deps.identity.classify(id)),
      refreshIdentity: () => ctx.deps.identity.refresh(true),
      directoryMembersFor: (ids) => ctx.app.directoryMembersFor(ids),
      upsertChannels: (...args) => ctx.app.upsertChannels(...args),
    },
    principalId,
    body,
    checked.value.access,
    (slack as Record<string, unknown>).createChannel,
  );
  if (!provisioned.ok) {
    if ("personaResult" in provisioned) return respond(ctx, provisioned.personaResult, "persona");
    return sendJson(ctx.res, provisioned.status, { error: provisioned.error, message: provisioned.message });
  }
  return sendJson(ctx.res, 201, {
    persona: provisioned.persona,
    slackChannel: provisioned.slackChannel,
    ...(provisioned.slackWarning ? { slackWarning: provisioned.slackWarning } : {}),
  });
}

async function suggestPersona(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "body");
  if (!personas || !principalId) return;
  const scope = await resolvePersonaReadScope(ctx, principalId);
  respond(
    ctx,
    await personas.suggest(principalId, isObj(ctx.body) ? ctx.body.brief : undefined, scope.onlyScopes),
    null,
  );
}

async function resolvePersonaIconUrl(ctx: ApiCtx, icon: Icon | undefined): Promise<string | undefined> {
  if (icon?.kind === "image") return icon.url.startsWith("https://") ? icon.url : undefined;
  if (icon?.kind === "emoji") return emojiImageUrl(icon.value);
  if (icon?.kind !== "custom") return undefined;
  const raw = (await ctx.deps.config.getSlackEmojiCatalogDurable(orgScope(ctx.deps)))?.emoji ?? {};
  const value = raw[icon.name];
  const url = value?.startsWith("alias:") ? raw[value.slice("alias:".length)] : value;
  return url?.startsWith("https://") ? url : undefined;
}

async function syncPersonaSlackIcon(
  ctx: ApiCtx,
  personaId: string,
  icon: Icon | undefined,
  updatedBy: string,
): Promise<string | undefined> {
  const iconUrl = await resolvePersonaIconUrl(ctx, icon);
  if (!iconUrl) return undefined;
  const outcome = await ctx.deps.slackInstallation?.setAppIcon({ personaId, iconUrl, updatedBy });
  return outcome && !outcome.ok ? outcome.error : undefined;
}

async function updatePersona(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "body");
  if (!personas || !principalId || !requirePersonaManagement(ctx, principalId)) return;
  const result = await personas.update(principalId, ctx.params.id!, ctx.body);
  if (result.status === "ok" && isObj(ctx.body) && "icon" in ctx.body && result.value.icon) {
    const slackIconWarning = await syncPersonaSlackIcon(ctx, result.value.id, result.value.icon, principalId);
    if (slackIconWarning) return sendJson(ctx.res, 200, { persona: result.value, slackIconWarning });
  }
  respond(ctx, result, "persona");
}

function auditPersona(ctx: ApiCtx, principalId: string, personaId: string, action: string, resource: string): void {
  audit(ctx, { principalId, action, resource, scopeLabel: scopeId("persona", personaId) });
}

async function deletePersona(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "body");
  if (!personas || !principalId || !requirePersonaManagement(ctx, principalId)) return;
  const id = ctx.params.id!;
  if (!(await actionApproved(ctx, { summary: `Delete persona ${id}` }))) return;
  const result = await personas.remove(tenantOf(ctx), principalId, id, (grantId) =>
    auditPersona(ctx, principalId, id, "keychain.revoke", grantId),
  );
  if (result.status === "ok") auditPersona(ctx, principalId, id, "persona.delete", id);
  respond(ctx, result, "deleted");
}

const VERSION_PAGE = 20;

function positiveInt(value: string | null | undefined): number | undefined {
  const n = Number(value);
  return value && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

async function listPersonaVersions(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "query");
  if (!personas || !principalId) return;
  const before = ctx.url.searchParams.get("before");
  if (before !== null && positiveInt(before) === undefined)
    return sendJson(ctx.res, 400, { error: "bad_request", message: "before must be a positive integer" });
  const limit = ctx.url.searchParams.get("limit");
  if (limit !== null && positiveInt(limit) === undefined)
    return sendJson(ctx.res, 400, { error: "bad_request", message: "limit must be a positive integer" });
  const scope = await resolvePersonaReadScope(ctx, principalId);
  respond(
    ctx,
    await personas.versions(
      principalId,
      ctx.params.id!,
      {
        ...(before ? { before: Number(before) } : {}),
        limit: limit ? Number(limit) : VERSION_PAGE,
        ...(ctx.url.searchParams.get("full") === "1" ? { full: true } : {}),
      },
      scope.onlyScopes,
    ),
    null,
  );
}

async function restorePersonaVersion(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "body");
  if (!personas || !principalId || !requirePersonaManagement(ctx, principalId)) return;
  const version = positiveInt(ctx.params.version);
  if (version === undefined)
    return sendJson(ctx.res, 400, { error: "bad_request", message: "version must be a positive integer" });
  const result = await personas.restore(principalId, ctx.params.id!, version);
  if (result.status === "ok" && result.value.icon) {
    const slackIconWarning = await syncPersonaSlackIcon(ctx, result.value.id, result.value.icon, principalId);
    if (slackIconWarning) return sendJson(ctx.res, 200, { persona: result.value, slackIconWarning });
  }
  respond(ctx, result, "persona");
}

function withPersonaAccessLock<T>(ctx: ApiCtx, personaId: string, fn: () => Promise<T>): Promise<T> {
  return ctx.deps.advisoryLock.withLock(`persona-access:${tenantOf(ctx).id}:${personaId}`, fn);
}

async function setPersonaAccess(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "body");
  if (!personas || !principalId || !requirePersonaManagement(ctx, principalId)) return;
  const body = isObj(ctx.body) ? ctx.body : {};
  const access = body.access;
  if ("chatBot" in body && "access" in body)
    return sendJson(ctx.res, 400, { error: "use access or chatBot, not both" });
  const id = ctx.params.id!;
  await withPersonaAccessLock(ctx, id, async () => {
    const chatBot = typeof body.chatBot === "string" ? body.chatBot : undefined;
    const validated = personas.validateAccess(access);
    if (!chatBot && validated.ok) {
      const current = await personas.detail(principalId, id);
      if (current.status === "ok" && current.value.role === "owner") {
        const alreadyPinned = new Set<string>(
          current.value.access.filter((grant) => grant.pinned).map((grant) => grant.scopeId),
        );
        if (!(await requirePinnedScopeMembership(ctx, principalId, validated.entries, alreadyPinned))) return;
        if (body.confirmPublicCredentialAccess !== true && current.value.credentials.length > 0) {
          const existing = new Set<string>(current.value.access.map((grant) => grant.scopeId));
          const addedScopes = validated.entries.map((entry) => entry.scopeId).filter((scope) => !existing.has(scope));
          if (addedScopes.length) {
            const allOwn = current.value.credentials.every((c) => samePerson(c.ownerId, principalId));
            const message = await credentialExposureWarning(
              ctx,
              principalId,
              current.value.name,
              addedScopes,
              current.value.credentials.map((c) => c.service),
              allOwn,
            );
            if (message) return sendJson(ctx.res, 409, { error: "confirm_credential_exposure", message });
          }
        }
      }
    }
    const result = chatBot
      ? await personas.grantChat(tenantOf(ctx), principalId, id, chatBot)
      : await personas.setAccess(principalId, id, access);
    if (result.status !== "ok") return respond(ctx, result, "access");
    if (chatBot) auditPersona(ctx, principalId, id, "persona.grant_chat", scopeId("persona", chatBot));
    respond(ctx, { status: "ok", value: await labelPersonaAccess(ctx, principalId, result.value) }, "access");
  });
}

async function keychainResult<T>(ctx: ApiCtx, fn: () => Promise<PersonaResult<T>>, key: string): Promise<void> {
  try {
    respond(ctx, await fn(), key);
  } catch (e) {
    if (e instanceof KeychainError) return sendJson(ctx.res, e.status, { error: "keychain", message: e.message });
    throw e;
  }
}

async function attachCredential(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "body");
  if (!personas || !principalId || !requirePersonaManagement(ctx, principalId)) return;
  const body = isObj(ctx.body) ? ctx.body : {};
  const credentialId = body.credentialId;
  const id = ctx.params.id!;
  const summary = `Lend credential ${String(credentialId)} to persona ${id}`;
  if (!(await actionApproved(ctx, { summary }))) return;
  await withPersonaAccessLock(ctx, id, async () => {
    if (body.confirmPublicCredentialAccess !== true && typeof credentialId === "string" && credentialId) {
      const current = await personas.detail(principalId, id);
      if (current.status === "ok" && current.value.role === "owner") {
        const cred = await ctx.deps.keychain?.getCredential(credentialId);
        if (cred && samePerson(cred.ownerId, principalId)) {
          const message = await credentialExposureWarning(
            ctx,
            principalId,
            current.value.name,
            current.value.access.map((grant) => grant.scopeId),
            [cred.service],
          );
          if (message) return sendJson(ctx.res, 409, { error: "confirm_credential_exposure", message });
        }
      }
    }
    await keychainResult(
      ctx,
      async () => {
        const result = await personas.attachCredential(principalId, id, credentialId);
        if (result.status === "ok")
          auditPersona(ctx, principalId, id, "persona.credential.attach", result.value.grantId);
        return result;
      },
      "credential",
    );
  });
}

async function detachCredential(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "body");
  if (!personas || !principalId || !requirePersonaManagement(ctx, principalId)) return;
  const [id, grantId] = [ctx.params.id!, ctx.params.grantId!];
  await keychainResult(
    ctx,
    async () => {
      const result = await personas.detachCredential(principalId, id, grantId, (revoked) =>
        auditPersona(ctx, principalId, id, "keychain.revoke", revoked),
      );
      if (result.status === "ok") auditPersona(ctx, principalId, id, "persona.credential.detach", grantId);
      return result;
    },
    "detached",
  );
}

async function setSessionPersona(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "body");
  if (!personas || !principalId) return;
  const sessionId = ctx.params.id!;
  if (ctx.capability && ctx.capability.sessionId !== sessionId)
    return sendJson(ctx.res, 403, { error: "forbidden", message: "an agent can only set its own session's persona" });
  const viewed = await ctx.app.getSessionForViewer(sessionId, ctx.capability ?? { actorId: principalId }, {
    tailTurns: 1,
  });
  const stored = !viewed && ctx.capability?.botActor ? await ctx.deps.sessions.get(sessionId) : null;
  if (stored && !sessionVisibleTo(ctx.capability!, stored))
    return sendJson(ctx.res, 403, { error: "forbidden", message: "this conversation is no longer accessible" });
  if (!viewed) return sendJson(ctx.res, 404, { error: "not_found" });
  const personaId = isObj(ctx.body) ? ctx.body.personaId : undefined;
  if (personaId !== null && (typeof personaId !== "string" || !personaId))
    return sendJson(ctx.res, 400, { error: "bad_request", message: "personaId (string or null) required" });
  const scope = await resolvePersonaReadScope(ctx, principalId);
  respond(ctx, await personas.assign(principalId, viewed.session, personaId, scope.onlyScopes), "persona");
}

async function authorizePersonaSlack(
  ctx: ApiCtx,
  principalId: string,
): Promise<{ id: string; name: string; description: string; icon?: Icon } | null> {
  const personas = service(ctx);
  if (!personas || !requirePersonaManagement(ctx, principalId)) return null;
  const id = ctx.params.id!;
  const detail = await personas.detail(principalId, id);
  if (detail.status === "ok") {
    if (detail.value.role === "owner" || (await isOrgAdmin(ctx, principalId))) {
      return {
        id: detail.value.id,
        name: detail.value.name,
        description: detail.value.description,
        icon: detail.value.icon,
      };
    }
    sendJson(ctx.res, 403, { error: "forbidden", message: "only an org admin or persona owner can manage Slack apps" });
    return null;
  }
  respond(ctx, detail, "persona");
  return null;
}

async function getPersonaSlack(ctx: ApiCtx): Promise<void> {
  const principalId = principalOf(ctx, "query");
  if (!principalId) return;
  const persona = await authorizePersonaSlack(ctx, principalId);
  if (!persona) return;
  sendJson(ctx.res, 200, await ctx.deps.slackInstallation.appStatus(persona.id, persona.name));
}

async function createPersonaSlack(ctx: ApiCtx): Promise<void> {
  const principalId = principalOf(ctx, "body");
  if (!principalId) return;
  const persona = await authorizePersonaSlack(ctx, principalId);
  if (!persona) return;
  const body = isObj(ctx.body) ? ctx.body : {};
  let configToken: string | undefined;
  if (typeof body.refreshToken === "string" && body.refreshToken.trim()) configToken = body.refreshToken;
  else if (typeof body.configToken === "string") configToken = body.configToken;
  try {
    const iconUrl = await resolvePersonaIconUrl(ctx, persona.icon);
    const created = await ctx.deps.slackInstallation.createApp({
      personaId: persona.id,
      name: persona.name,
      description: persona.description,
      ...(iconUrl ? { iconUrl } : {}),
      ...(configToken ? { configToken } : {}),
      saveOrgConfigToken: false,
      ...(body.orgDeploy === true ? { orgDeploy: true } : {}),
      updatedBy: principalId,
    });
    audit(ctx, {
      principalId,
      action: "persona-slack.create",
      resource: "persona-slack",
      scopeLabel: scopeId("persona", persona.id),
    });
    sendJson(ctx.res, 200, {
      ...created.status,
      ...(created.iconWarning ? { slackIconWarning: created.iconWarning } : {}),
    });
  } catch (error) {
    sendJson(ctx.res, 400, { error: "slack_app_create_failed", message: errMessage(error) });
  }
}

async function putPersonaSlack(ctx: ApiCtx): Promise<void> {
  const principalId = principalOf(ctx, "body");
  if (!principalId) return;
  const persona = await authorizePersonaSlack(ctx, principalId);
  if (!persona) return;
  const body = isObj(ctx.body) ? ctx.body : {};
  const botToken = typeof body.botToken === "string" ? body.botToken : "";
  const signingSecret = typeof body.signingSecret === "string" ? body.signingSecret : "";
  try {
    const status = await ctx.deps.slackInstallation.attachHttpApp({
      personaId: persona.id,
      botToken,
      signingSecret,
      updatedBy: principalId,
    });
    audit(ctx, {
      principalId,
      action: "persona-slack.attach",
      resource: "persona-slack",
      scopeLabel: scopeId("persona", persona.id),
    });
    sendJson(ctx.res, 200, status);
  } catch (error) {
    sendJson(ctx.res, 400, { error: "invalid_persona_slack", message: errMessage(error) });
  }
}

async function deletePersonaSlack(ctx: ApiCtx): Promise<void> {
  const principalId = principalOf(ctx, "body");
  if (!principalId) return;
  const persona = await authorizePersonaSlack(ctx, principalId);
  if (!persona) return;
  const deleteRemote =
    ctx.url.searchParams.get("deleteRemote") === "true" || (isObj(ctx.body) && ctx.body.deleteRemote === true);
  try {
    await ctx.deps.slackInstallation.deleteApp({
      personaId: persona.id,
      updatedBy: principalId,
      deleteRemote,
    });
    audit(ctx, {
      principalId,
      action: "persona-slack.delete",
      resource: "persona-slack",
      scopeLabel: scopeId("persona", persona.id),
    });
    sendJson(ctx.res, 200, await ctx.deps.slackInstallation.appStatus(persona.id, persona.name));
  } catch (error) {
    sendJson(ctx.res, 400, { error: "slack_app_delete_failed", message: errMessage(error) });
  }
}

async function botMemoryEditor(ctx: ApiCtx, from: "query" | "body"): Promise<ScopeId | null> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, from);
  if (!personas || !principalId) return null;
  const role = await personas.role(principalId, ctx.params.id!);
  if (role !== "owner" && role !== "write") {
    sendJson(ctx.res, 404, { error: "not_found" });
    return null;
  }
  return scopeId("persona", ctx.params.id!);
}

async function getBotMemoryJobs(ctx: ApiCtx): Promise<void> {
  const scope = await botMemoryEditor(ctx, "query");
  if (scope) sendJson(ctx.res, 200, await ctx.deps.botMemoryJobs.status(tenantOf(ctx), scope));
}

async function requestBotMemoryJob(ctx: ApiCtx): Promise<void> {
  const scope = await botMemoryEditor(ctx, "body");
  if (!scope) return;
  const run = isObj(ctx.body) ? ctx.body.run : undefined;
  if (run !== "extract" && run !== "dream")
    return sendJson(ctx.res, 400, { error: "bad_request", message: 'run must be "extract" or "dream"' });
  if (!(await ctx.deps.botMemoryJobs.request(tenantOf(ctx), scope, run)))
    return sendJson(ctx.res, 404, { error: "no_memory_jobs", message: "This Bot has no memory jobs yet." });
  sendJson(ctx.res, 202, await ctx.deps.botMemoryJobs.status(tenantOf(ctx), scope));
}

export const personaRoutes: ReadonlyArray<Route<ApiCtx>> = [
  ...withActor("query.principalId", [
    { method: "GET", path: "/v1/personas", browser: true, auth: "either", handle: listPersonas },
    { method: "GET", path: "/v1/personas/:id", browser: true, auth: "either", handle: getPersona },
    { method: "GET", path: "/v1/personas/:id/versions", browser: true, auth: "either", handle: listPersonaVersions },
    { method: "GET", path: "/v1/personas/:id/slack", browser: true, auth: "either", handle: getPersonaSlack },
    { method: "GET", path: "/v1/personas/:id/memory/jobs", browser: true, auth: "either", handle: getBotMemoryJobs },
  ]),
  ...withActor("body.principalId", [
    { method: "POST", path: "/v1/personas", browser: true, auth: "either", handle: createPersona },
    { method: "POST", path: "/v1/personas/suggest", browser: true, auth: "either", handle: suggestPersona },
    { method: "PATCH", path: "/v1/personas/:id", browser: true, auth: "either", handle: updatePersona },
    { method: "DELETE", path: "/v1/personas/:id", browser: "self", auth: "either", handle: deletePersona },
    {
      method: "POST",
      path: "/v1/personas/:id/memory/jobs",
      browser: true,
      auth: "either",
      handle: requestBotMemoryJob,
    },
    {
      method: "POST",
      path: "/v1/personas/:id/versions/:version/restore",
      browser: true,
      auth: "either",
      handle: restorePersonaVersion,
    },
    { method: "PUT", path: "/v1/personas/:id/access", browser: true, auth: "either", handle: setPersonaAccess },
    { method: "POST", path: "/v1/personas/:id/credentials", browser: "self", auth: "either", handle: attachCredential },
    {
      method: "DELETE",
      path: "/v1/personas/:id/credentials/:grantId",
      browser: "self",
      auth: "either",
      handle: detachCredential,
    },
    {
      method: "POST",
      path: "/v1/personas/:id/slack/create",
      browser: true,
      auth: "either",
      handle: createPersonaSlack,
    },
    { method: "PUT", path: "/v1/personas/:id/slack", browser: true, auth: "either", handle: putPersonaSlack },
    { method: "DELETE", path: "/v1/personas/:id/slack", browser: true, auth: "either", handle: deletePersonaSlack },
    { method: "PUT", path: "/v1/sessions/:id/persona", browser: true, auth: "either", handle: setSessionPersona },
  ]),
];
