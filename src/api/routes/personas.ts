import { sendJson } from "../http.ts";
import { errMessage, swallowAs } from "../../util/errors.ts";
import { audit, isObj, isOrgAdmin, orgScope, requirePersonAuthority } from "./shared.ts";
import { tenantOf, withActor, type ApiCtx, type Route } from "./route.ts";
import { KeychainError } from "../../credentials/keychain.ts";
import { samePerson } from "../../directory/person.ts";
import type { PersonaResult } from "../../personas/persona-service.ts";
import {
  credentialExposureWarning,
  inviteAccessToSlackChannel,
  mergePinnedChannel,
  normalizeNewChannelName,
  pinnedChannelScope,
  slackApiCall,
  teamNamesForAccess,
  workspaceSlackBotToken,
} from "../../personas/persona-slack-channel.ts";
import type { ProjectIcon } from "../../projects/project-store.ts";
import type { Cron } from "../../triggers/types.ts";
import { isOwnScopeBotWork } from "../../resolution/context-filter.ts";
import { sessionVisibleTo } from "../../sessions/session-rows.ts";
import { parseScopeId, scopeId } from "../../types.ts";
import { actionApproved } from "../action-approval.ts";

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
  if (result.status === "disabled")
    return sendJson(ctx.res, 404, { error: "personas_disabled", message: "personas are not enabled for you" });
  if (result.status === "forbidden")
    return sendJson(ctx.res, 403, { error: "forbidden", message: "your role on this persona does not allow that" });
  return sendJson(ctx.res, 404, { error: "not_found" });
}

function service(ctx: ApiCtx) {
  if (!ctx.app.personas) sendJson(ctx.res, 503, { error: "personas unavailable" });
  return ctx.app.personas;
}

async function listPersonas(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "query");
  if (!personas || !principalId) return;
  const result = await personas.list(principalId);
  if (result.status !== "ok") return respond(ctx, result, "personas");
  const crons = await cronsByPersona(ctx, personas, principalId);
  const value = result.value.map((persona) => ({ ...persona, crons: crons.get(persona.id) ?? [] }));
  respond(ctx, { status: "ok", value }, "personas");
}

async function getPersona(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "query");
  if (!personas || !principalId) return;
  const result = await personas.detail(principalId, ctx.params.id!);
  if (result.status !== "ok") return respond(ctx, result, "persona");
  const teamNames = await teamNamesForAccess(ctx, result.value.access);
  const access = await Promise.all(
    result.value.access.map(async (grant) => ({ ...grant, label: await granteeLabel(ctx, grant.scopeId, teamNames) })),
  );
  const home = `persona:${result.value.id}`;
  const skills = (await ctx.app.listVisibleSkills(principalId, isOwnScopeBotWork(ctx.capability)))
    .flatMap((row) => row.shadowed.concat(row.skill ?? []))
    .filter((skill) => skill.scopeId === home)
    .map((skill) => ({ id: skill.id, name: skill.manifest.name, description: skill.manifest.description }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const crons = (await cronsByPersona(ctx, personas, principalId)).get(result.value.id) ?? [];
  respond(ctx, { status: "ok", value: { ...result.value, access, skills, crons } }, "persona");
}

async function cronsByPersona(
  ctx: ApiCtx,
  personas: NonNullable<ApiCtx["app"]["personas"]>,
  principalId: string,
): Promise<Map<string, PersonaCron[]>> {
  const { owned, visible } = await ctx.app.listCronsForViewer(principalId);
  const crons = [...new Map([...owned, ...visible].map((c) => [c.id, c])).values()].filter((c) => !c.archived);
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

async function granteeLabel(
  ctx: ApiCtx,
  scope: string,
  teamNames?: ReadonlyMap<string, string>,
): Promise<string | undefined> {
  const [kind, ...rest] = scope.split(":");
  const ref = rest.join(":");
  if (kind === "channel") return ctx.app.channelName(ref).catch(swallowAs(`persona grantee label ${scope}`, undefined));
  if (kind === "personal")
    return (
      (await ctx.app.directoryMember(ref).catch(swallowAs(`persona grantee label ${scope}`, null)))?.displayName ||
      undefined
    );
  if (kind === "team") return teamNames?.get(ref);
  return undefined;
}

async function createPersona(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "body");
  if (!personas || !principalId) return;
  const body = isObj(ctx.body) ? ctx.body : {};
  const slack = body.slack;
  if (slack === undefined) return respond(ctx, await personas.create(principalId, ctx.body), "persona", 201);
  if (!isObj(slack)) return sendJson(ctx.res, 400, { error: "invalid", message: "slack must be an object" });
  const hasCreate = slack.createChannel !== undefined;
  const hasExisting = slack.channelId !== undefined;
  if (hasCreate && hasExisting)
    return sendJson(ctx.res, 400, {
      error: "invalid",
      message: "pass either slack.createChannel or slack.channelId, not both",
    });
  if (!hasCreate && !hasExisting) return respond(ctx, await personas.create(principalId, ctx.body), "persona", 201);

  const checked = await personas.validateCreate(principalId, body);
  if (checked.status !== "ok") return respond(ctx, checked, "persona");

  if (hasExisting) {
    if (typeof slack.channelId !== "string" || !slack.channelId.trim() || slack.channelId.includes(":"))
      return sendJson(ctx.res, 400, { error: "invalid", message: "slack.channelId must be a Slack channel id" });
    const channelId = slack.channelId.trim();
    const channel = (await ctx.app.directoryChannelsFor(principalId)).find((c) => c.channelId === channelId);
    if (!channel)
      return sendJson(ctx.res, 403, {
        error: "forbidden",
        message: "You must be a member of that Slack channel to link it.",
      });
    const channelScope = pinnedChannelScope(channelId);
    const existingPin = await personas.pinnedIn([channelScope]);
    if (existingPin.has(channelScope))
      return sendJson(ctx.res, 400, {
        error: "invalid",
        message: `${channelScope} already has another persona pinned; unpin it there first`,
      });
    if (!channel.isPrivate) {
      const botToken = await workspaceSlackBotToken(ctx);
      if (botToken) {
        const joined = await slackApiCall(ctx, botToken, "conversations.join", { channel: channelId });
        if (!joined.ok && joined.error !== "already_in_channel")
          return sendJson(ctx.res, 400, {
            error: "slack_channel_join_failed",
            message: `Couldn't join #${channel.name} in Slack (${joined.error ?? "unknown error"}).`,
          });
      }
    }
    const created = await personas.create(principalId, {
      ...body,
      access: mergePinnedChannel(checked.value.access, channelScope),
    });
    if (created.status !== "ok") return respond(ctx, created, "persona");
    return sendJson(ctx.res, 201, {
      persona: created.value,
      slackChannel: { channelId: channel.channelId, name: channel.name, isPrivate: channel.isPrivate === true },
    });
  }

  const spec = slack.createChannel;
  if (!isObj(spec) || typeof spec.name !== "string")
    return sendJson(ctx.res, 400, { error: "invalid", message: "slack.createChannel.name must be a string" });
  if (spec.isPrivate !== undefined && typeof spec.isPrivate !== "boolean")
    return sendJson(ctx.res, 400, { error: "invalid", message: "slack.createChannel.isPrivate must be a boolean" });
  const channelName = normalizeNewChannelName(spec.name);
  if (!channelName)
    return sendJson(ctx.res, 400, { error: "invalid", message: "Slack channel name must contain letters or digits" });
  const botToken = await workspaceSlackBotToken(ctx);
  if (!botToken)
    return sendJson(ctx.res, 400, {
      error: "slack_not_configured",
      message: "Slack is not configured on this workspace.",
    });
  const hasOrgGrant = checked.value.access.some((entry) => parseScopeId(entry.scopeId).kind === "org");
  const isPrivate = spec.isPrivate ?? !hasOrgGrant;
  const createdChannel = await slackApiCall(ctx, botToken, "conversations.create", {
    name: channelName,
    is_private: isPrivate,
  });
  if (!createdChannel.ok || !createdChannel.channel?.id) {
    const code = createdChannel.error ?? "unknown";
    const message =
      code === "name_taken"
        ? `A Slack channel named #${channelName} already exists. Pick a different name or link the existing channel.`
        : `Couldn't create #${channelName} in Slack (${code}).`;
    return sendJson(ctx.res, 400, {
      error: code === "name_taken" ? "slack_channel_exists" : "slack_channel_create_failed",
      message,
    });
  }
  const createdId = createdChannel.channel.id;
  const createdName = createdChannel.channel.name || channelName;
  const createdPrivate = createdChannel.channel.is_private ?? isPrivate;
  let created: PersonaResult<Awaited<ReturnType<typeof personas.create>> extends PersonaResult<infer T> ? T : never>;
  try {
    created = await personas.create(principalId, {
      ...body,
      access: mergePinnedChannel(checked.value.access, pinnedChannelScope(createdId)),
    });
  } catch (error) {
    await slackApiCall(ctx, botToken, "conversations.archive", { channel: createdId }).catch(
      swallowAs("persona create: rollback archive slack channel", null),
    );
    throw error;
  }
  if (created.status !== "ok") {
    await slackApiCall(ctx, botToken, "conversations.archive", { channel: createdId }).catch(
      swallowAs("persona create: rollback archive slack channel", null),
    );
    return respond(ctx, created, "persona");
  }
  const invite = await inviteAccessToSlackChannel(ctx, botToken, createdId, checked.value.access);
  const roster = invite.principals.map((pid) => ({ channelId: createdId, principalId: pid }));
  await ctx.app
    .upsertChannels(
      [{ channelId: createdId, name: createdName, isPrivate: createdPrivate }],
      roster,
      Date.now(),
      [createdId],
      [],
      true,
    )
    .catch(swallowAs("persona create: directory upsert channel", false));
  return sendJson(ctx.res, 201, {
    persona: created.value,
    slackChannel: { channelId: createdId, name: createdName, isPrivate: createdPrivate, invited: invite.invited },
    ...(invite.warning ? { slackWarning: invite.warning } : {}),
  });
}

async function suggestPersona(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "body");
  if (!personas || !principalId) return;
  respond(ctx, await personas.suggest(principalId, isObj(ctx.body) ? ctx.body.brief : undefined), null);
}

async function routePersona(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "body");
  if (!personas || !principalId) return;
  respond(ctx, await personas.route(tenantOf(ctx), principalId, isObj(ctx.body) ? ctx.body.draft : undefined), null);
}

async function resolvePersonaIconUrl(ctx: ApiCtx, icon: ProjectIcon | undefined): Promise<string | undefined> {
  if (icon?.kind === "image") return icon.url.startsWith("https://") ? icon.url : undefined;
  if (icon?.kind !== "custom") return undefined;
  const raw = (await ctx.deps.config.getSlackEmojiCatalogDurable(orgScope(ctx.deps)))?.emoji ?? {};
  const value = raw[icon.name];
  const url = value?.startsWith("alias:") ? raw[value.slice("alias:".length)] : value;
  return url?.startsWith("https://") ? url : undefined;
}

async function syncPersonaSlackIcon(
  ctx: ApiCtx,
  personaId: string,
  icon: ProjectIcon | undefined,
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
  if (!personas || !principalId) return;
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
  if (!personas || !principalId || !requirePersonAuthority(ctx)) return;
  const id = ctx.params.id!;
  if (!(await actionApproved(ctx, { summary: `Delete persona ${id}` }))) return;
  const result = await personas.remove(principalId, id, (grantId) =>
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
  respond(
    ctx,
    await personas.versions(principalId, ctx.params.id!, {
      ...(before ? { before: Number(before) } : {}),
      limit: limit ? Number(limit) : VERSION_PAGE,
      ...(ctx.url.searchParams.get("full") === "1" ? { full: true } : {}),
    }),
    null,
  );
}

async function restorePersonaVersion(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "body");
  if (!personas || !principalId) return;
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

async function setPersonaAccess(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "body");
  if (!personas || !principalId || !requirePersonAuthority(ctx)) return;
  const body = isObj(ctx.body) ? ctx.body : {};
  const access = body.access;
  if (body.confirmPublicCredentialAccess !== true) {
    const validated = personas.validateAccess(access);
    if (validated.ok) {
      const current = await personas.detail(principalId, ctx.params.id!);
      if (current.status === "ok" && current.value.role === "owner" && current.value.credentials.length > 0) {
        const existing = new Set<string>(current.value.access.map((grant) => grant.scopeId));
        const addedScopes = validated.entries.map((entry) => entry.scopeId).filter((scope) => !existing.has(scope));
        if (addedScopes.length) {
          const allOwn = current.value.credentials.every((c) => samePerson(c.ownerId, principalId));
          const message = await credentialExposureWarning(
            ctx,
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
  respond(ctx, await personas.setAccess(principalId, ctx.params.id!, access), "access");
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
  if (!personas || !principalId || !requirePersonAuthority(ctx)) return;
  const body = isObj(ctx.body) ? ctx.body : {};
  const credentialId = body.credentialId;
  const id = ctx.params.id!;
  if (body.confirmPublicCredentialAccess !== true && typeof credentialId === "string" && credentialId) {
    const current = await personas.detail(principalId, id);
    if (current.status === "ok" && current.value.role === "owner") {
      const cred = await ctx.deps.keychain?.getCredential(credentialId);
      if (cred && samePerson(cred.ownerId, principalId)) {
        const message = await credentialExposureWarning(
          ctx,
          current.value.name,
          current.value.access.map((grant) => grant.scopeId),
          [cred.service],
        );
        if (message) return sendJson(ctx.res, 409, { error: "confirm_credential_exposure", message });
      }
    }
  }
  const summary = `Lend credential ${String(credentialId)} to persona ${id}`;
  if (!(await actionApproved(ctx, { summary }))) return;
  await keychainResult(
    ctx,
    async () => {
      const result = await personas.attachCredential(principalId, id, credentialId);
      if (result.status === "ok") auditPersona(ctx, principalId, id, "persona.credential.attach", result.value.grantId);
      return result;
    },
    "credential",
  );
}

async function detachCredential(ctx: ApiCtx): Promise<void> {
  const personas = service(ctx);
  const principalId = personas && principalOf(ctx, "body");
  if (!personas || !principalId || !requirePersonAuthority(ctx)) return;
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
  respond(ctx, await personas.assign(principalId, viewed.session, personaId), "persona");
}

async function authorizePersonaSlack(
  ctx: ApiCtx,
  principalId: string,
): Promise<{ id: string; name: string; description: string; icon?: ProjectIcon } | null> {
  const personas = service(ctx);
  if (!personas) return null;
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

export const personaRoutes: ReadonlyArray<Route<ApiCtx>> = [
  ...withActor("query.principalId", [
    { method: "GET", path: "/v1/personas", browser: true, auth: "either", handle: listPersonas },
    { method: "GET", path: "/v1/personas/:id", browser: true, auth: "either", handle: getPersona },
    { method: "GET", path: "/v1/personas/:id/versions", browser: true, auth: "either", handle: listPersonaVersions },
    { method: "GET", path: "/v1/personas/:id/slack", browser: true, auth: "either", handle: getPersonaSlack },
  ]),
  ...withActor("body.principalId", [
    { method: "POST", path: "/v1/personas", browser: true, auth: "either", handle: createPersona },
    { method: "POST", path: "/v1/personas/suggest", browser: true, auth: "either", handle: suggestPersona },
    { method: "POST", path: "/v1/personas/route", browser: true, auth: "source", handle: routePersona },
    { method: "PATCH", path: "/v1/personas/:id", browser: true, auth: "either", handle: updatePersona },
    { method: "DELETE", path: "/v1/personas/:id", browser: "self", auth: "either", handle: deletePersona },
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
