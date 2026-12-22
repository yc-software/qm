import { isDeepStrictEqual } from "node:util";
import { isPullKey } from "../auto-pilot/pull-watch.ts";
import { isSubagentThreadRef } from "../sessions/session-syscalls.ts";
import { canReconfigureCron } from "../../plugins/chassis/src/cron.ts";
import type { Destination } from "../types.ts";
import type { SignOffStep } from "../tools/sign-off.ts";
import { webhookSignOff } from "../webhooks/sign-off.ts";
import type { Cron, CronFireLogEntry, CronSchedule, CronScript, Webhook } from "../triggers/types.ts";
import { cronScriptFrom, scriptTrialRefusal } from "../cron/script.ts";
import { selfReadAudience } from "../auth/self-read-audience.ts";
import type { CreateCronInput, CronPatch } from "../cron/cron-store.ts";
import {
  invalidWebhookFilters,
  type CreateWebhookInput,
  type WebhookEvent,
  type WebhookPatch,
} from "../webhooks/webhook-store.ts";
import {
  asOrgAdmin,
  asScopeAdmin,
  personOrOwningBot,
  scopeAuthorizationClaims,
  type ActingClaims,
  type CapabilityClaims,
} from "../auth/capability-token.ts";
import {
  cronFireReadsNotes,
  describeRunNowRefusal,
  echoesCronContextMarkers,
  type Scheduler,
  type ScriptTrialCron,
} from "../cron/scheduler.ts";
import { DEFAULT_CRON_TIMEZONE } from "../cron/schedule.ts";
import { flatText } from "../util/text.ts";
import { personaOwner } from "../personas/persona-owner.ts";
import { canAdministerLoop } from "./loop-administration.ts";
import { resolveCapabilityDestination } from "./capability-destination.ts";
import { withSlackUnfurlOption, principalDestination } from "../reach/reach.ts";
import { resolveRoomAudience, type ResolvedRoomAudience } from "../reach/room-audience.ts";
import { notifyOwnerOfCronEdit, type CronEditDetail } from "../triggers/edit-notice.ts";
import { errMessage, swallowAs, swallow } from "../util/errors.ts";
import { SoulUpdateDeniedError, SoulVersionConflictError, type SessionViewer } from "./app-types.ts";
import { AdminError } from "../admin/admin-service.ts";
import { appTransferPolicy, DeployAccessError } from "../deploy/deploy-service.ts";
import {
  type ArtifactHome,
  type ArtifactType,
  isMultiMemberSkillScope,
  carriesPersonAuthority,
  resolveShareTarget,
  type ShareAccessResult,
  type ShareArtifactRequest,
  type ShareArtifactResult,
  SHARED_SKILL_REFUSAL,
  shareOffers,
  ARTIFACT_NOUN,
} from "./artifact-share.ts";
import { parseScopeId, scopeId, scopeLabel, type Permission, type ScopeId } from "../types.ts";
import {
  administersCron,
  canAdministerCron,
  cronTaskRewrite,
  cronTrialAudience,
  ownsCron,
  retiresCron,
} from "./cron-administration.ts";
import { deliversToOwner, withSharing } from "./app-cron-share.ts";
import type { App, VisibleCron } from "./app.ts";
import { ambientTenant, explicitTenantId, type Tenant } from "../tenants/context.ts";
import { isOwnScopeBotWork, loadsScopeContext } from "../resolution/context-filter.ts";

export interface CronCreateRequest {
  distinctFromWatchIds?: string[];
  watchKey?: string;
  watchSubmitSha?: string;
  runtime?: Cron["runtime"];
  schedule: CronSchedule;
  title?: string;
  action?: string;
  text?: string;
  recipient?: string;
  channel?: string;
  participants?: string[];
  scope?: "personal";
  destinationKey?: string;
  unfurlLinks?: boolean;
  session?: boolean;
  script?: CronScript;
  persona?: string | null;
}

export type CronCreateResult =
  | {
      ok: true;
      cron: Cron;
      recipient?: { principalId: string; displayName: string };
      channel?: { channelId: string; name: string };
      group?: { groupId: string };
    }
  | {
      ok: false;
      code:
        | "bad_request"
        | "recipient_not_found"
        | "ambiguous_recipient"
        | "channel_not_found"
        | "ambiguous_channel"
        | "group_not_found"
        | "not_a_member"
        | "identity_unverified"
        | "unknown_destination"
        | "forbidden"
        | "cron_create_failed";
      message: string;
      candidates?: Array<{ id: string; label: string }>;
    };

export interface WebhookCreateRequest {
  title?: string;
  action: string;
  verification: Webhook["verification"];
  filters?: Webhook["filters"];
  destinationKey?: string;
  persona?: string | null;
}

export type WebhookCreateResult =
  | { ok: true; webhook: Webhook; url: string; secret?: string }
  | {
      ok: false;
      code: "bad_request" | "forbidden" | "unknown_destination" | "webhook_create_failed" | "approval_required";
      message: string;
    };

type SignOff = (step: SignOffStep) => Promise<boolean>;

const SIGN_OFF_PENDING = "this step waits on the approval card sent to the person";
const unsigned: SignOff = async () => false;

export interface CronPatchRequest {
  runtime?: Cron["runtime"];
  title?: string;
  action?: string;
  text?: string;
  schedule?: CronSchedule;
  enabled?: boolean;
  archived?: boolean;
  unfurlLinks?: boolean;
  session?: boolean;
  script?: CronScript | null;
}

export interface CronRunsRequest {
  limit?: number;
}

export interface CronRunsResult {
  cron: Cron;
  runs: CronFireLogEntry[];
  total: number;
}

export const CRON_PATCH_NOTHING_TO_CHANGE =
  "nothing to change — pass title, task, schedule, enabled, archived, unfurlLinks, session, or script";

export const CRON_FIRE_NOTE_MAX_CHARS = 400;

export type ControlOk<T> = { ok: true } & T;
export type ControlErr<C extends string> = { ok: false; code: C; message: string };

export interface ControlService {
  inInternalRoom(claims: CapabilityClaims): Promise<boolean>;
  roomAudience(claims: CapabilityClaims): Promise<ResolvedRoomAudience>;
  createCron(
    tenant: Tenant,
    req: CronCreateRequest,
    claims: CapabilityClaims,
    enrollment?: { watchCreatedAt: number; watchedHeadSha?: string },
  ): Promise<CronCreateResult>;
  listCrons(claims: CapabilityClaims, tenant: Tenant): Promise<{ crons: Cron[]; visible: VisibleCron[] }>;
  getCron(
    id: string,
    claims: CapabilityClaims,
  ): Promise<ControlOk<{ cron: Cron; watchHere?: boolean }> | ControlErr<"not_found" | "forbidden">>;
  getCronRuns(
    id: string,
    req: CronRunsRequest,
    claims: CapabilityClaims,
  ): Promise<ControlOk<CronRunsResult> | ControlErr<"not_found" | "forbidden" | "bad_request">>;
  patchCron(
    id: string,
    req: CronPatchRequest,
    claims: CapabilityClaims,
  ): Promise<ControlOk<{ cron: Cron }> | ControlErr<"not_found" | "forbidden" | "bad_request" | "cron_update_failed">>;
  noteCron(
    id: string,
    text: string,
    claims: CapabilityClaims,
  ): Promise<ControlOk<{ applied: boolean }> | ControlErr<"not_found" | "forbidden" | "bad_request">>;
  deleteCron(
    id: string,
    claims: CapabilityClaims,
  ): Promise<ControlOk<Record<never, never>> | ControlErr<"not_found" | "forbidden">>;
  setCronEnabled(
    id: string,
    enabled: boolean,
    claims: CapabilityClaims,
  ): Promise<ControlOk<{ cron: Cron }> | ControlErr<"not_found" | "forbidden">>;
  runCron(
    id: string,
    claims: CapabilityClaims,
  ): Promise<
    | ControlOk<{ fireKey: string }>
    | ControlErr<"not_found" | "forbidden" | "unavailable" | "bad_request" | "already_running">
  >;
  retargetCron(
    id: string,
    destinationKey: string,
    claims: CapabilityClaims,
  ): Promise<ControlOk<{ cron: Cron }> | ControlErr<"not_found" | "forbidden" | "unknown_destination">>;
  createWebhook(
    req: WebhookCreateRequest,
    claims: CapabilityClaims,
    publicBase: string | undefined,
    signOff?: SignOff,
  ): Promise<WebhookCreateResult>;
  listWebhooks(viewer: SessionViewer): Promise<Webhook[]>;
  listWebhookEvents(
    id: string,
    claims: CapabilityClaims,
  ): Promise<ControlOk<{ events: WebhookEvent[] }> | ControlErr<"not_found" | "forbidden">>;
  setWebhookEnabled(
    id: string,
    enabled: boolean,
    claims: CapabilityClaims,
  ): Promise<ControlOk<Record<never, never>> | ControlErr<"not_found" | "forbidden">>;
  disableWebhook(
    id: string,
    claims: CapabilityClaims,
  ): Promise<ControlOk<Record<never, never>> | ControlErr<"not_found" | "forbidden">>;
  updateWebhook(
    id: string,
    patch: WebhookPatch,
    claims: CapabilityClaims,
  ): Promise<ControlOk<{ webhook: Webhook }> | ControlErr<"not_found" | "forbidden" | "bad_request">>;
  readSoul(claims: CapabilityClaims): { effectiveSoul: string; soul: string | null; soulVersion: number };
  writeSoul(
    content: string,
    claims: CapabilityClaims,
    expectedVersion?: number,
  ): Promise<ControlOk<{ version: number }> | ControlErr<SoulWriteFailureCode>>;
  shareArtifact(req: ShareArtifactRequest, claims: CapabilityClaims, signOff?: SignOff): Promise<ShareArtifactResult>;
  shareAccess(type: ArtifactType, id: string, claims: CapabilityClaims, tenant: Tenant): Promise<ShareAccessResult>;
}

type SoulWriteFailureCode = "soul_update_denied" | "soul_version_conflict" | "soul_update_failed";

function soulWriteFailureCode(e: unknown): SoulWriteFailureCode {
  if (e instanceof SoulUpdateDeniedError) return "soul_update_denied";
  if (e instanceof SoulVersionConflictError) return "soul_version_conflict";
  return "soul_update_failed";
}

export { administersCron, canAdministerCron, cronTaskRewrite, retiresCron };

async function inShareAudience(
  app: App,
  type: ArtifactType,
  home: ArtifactHome,
  capability: CapabilityClaims,
): Promise<boolean> {
  const { inOwnPrivate, roomScope } = selfReadAudience(capability, capability.actorId);
  if (inOwnPrivate) return app.authorizesAudienceScope(capability, capability.scopeId);
  return (
    roomScope !== undefined &&
    ((type !== "file" && type !== "meeting") || home.ownerScopeId === roomScope) &&
    (await app.authorizesAudienceScope(capability, roomScope)) &&
    (await app.roomAudience(capability)).internalRoom
  );
}

async function managesHome(app: App, type: ArtifactType, home: ArtifactHome, actor: ActingClaims): Promise<boolean> {
  return (
    (await app.canManageArtifactHome(home.ownerScopeId, home.createdBy, actor.actorId)) ||
    (type === "skill" ? asScopeAdmin(app, actor, home.ownerScopeId) : asOrgAdmin(app, actor))
  );
}

async function canShareArtifact(
  app: App,
  type: ArtifactType,
  home: ArtifactHome,
  cron: Cron | null,
  actor: ActingClaims,
): Promise<boolean> {
  if (type === "deploy") return app.canManageApp(home.id, actor);
  if (type === "cron") return cron !== null && canReconfigureCron(cron) && administersCron(app, cron, actor);
  if (!(await personOrOwningBot(actor, () => app.samePerson(home.createdBy, actor.actorId)))) return false;
  return (
    (await managesHome(app, type, home, actor)) ||
    (await app.artifactGrantPermission(home.ownerScopeId, home.grantRef, actor.actorId)) === "write"
  );
}

export async function administersWebhook(
  app: Parameters<typeof canAdministerWebhook>[0] & Pick<App, "isOrgAdmin">,
  webhook: Webhook,
  actor: Pick<CapabilityClaims, "actorId" | "botActor">,
): Promise<boolean> {
  return (await canAdministerWebhook(app, webhook, actor)) || asOrgAdmin(app, actor);
}

const WEBHOOK_OWNER_ONLY =
  "only the webhook's owner can edit it — its fires run as them. Create your own webhook to run a different task as yourself.";

function validateWebhookPatch(patch: WebhookPatch): ControlErr<"bad_request"> | null {
  if (patch.action === undefined && patch.title === undefined && patch.filters === undefined)
    return { ok: false, code: "bad_request", message: "expected a new task, title and/or filters" };
  if (patch.action !== undefined && !patch.action.trim())
    return { ok: false, code: "bad_request", message: "task cannot be empty" };
  if (patch.title !== undefined && !patch.title.trim())
    return { ok: false, code: "bad_request", message: "title cannot be empty" };
  if (invalidWebhookFilters(patch.filters))
    return { ok: false, code: "bad_request", message: "every filter requires a path and at least one value" };
  return null;
}

async function applyWebhookEdit(
  app: App,
  webhook: Webhook,
  patch: WebhookPatch,
  editor: ActingClaims,
): Promise<ControlOk<{ webhook: Webhook }> | ControlErr<"not_found" | "forbidden" | "bad_request">> {
  if (!(await app.samePerson(webhook.owner, editor.actorId)) && !(await asOrgAdmin(app, editor)))
    return { ok: false, code: "forbidden", message: WEBHOOK_OWNER_ONLY };
  const updated = await app.updateWebhook(webhook.id, patch);
  return updated
    ? { ok: true, webhook: updated }
    : { ok: false, code: "not_found", message: `no webhook ${webhook.id}` };
}

export async function editWebhook(
  app: App,
  id: string,
  patch: WebhookPatch,
  editor: ActingClaims,
): Promise<ControlOk<{ webhook: Webhook }> | ControlErr<"not_found" | "forbidden" | "bad_request">> {
  const invalid = validateWebhookPatch(patch);
  if (invalid) return invalid;
  const webhook = await app.getWebhook(id);
  if (!webhook) return { ok: false, code: "not_found", message: `no webhook ${id}` };
  if (!(await administersWebhook(app, webhook, editor)))
    return { ok: false, code: "forbidden", message: "not your webhook" };
  return applyWebhookEdit(app, webhook, patch, editor);
}

export async function canAdministerWebhook(
  app: Pick<App, "membershipControlsScope" | "managesScope" | "samePerson">,
  webhook: Pick<Webhook, "ownerScopeId" | "owner" | "botActor">,
  actor: Pick<CapabilityClaims, "actorId" | "botActor">,
  isActor?: (id: string) => Promise<boolean>,
): Promise<boolean> {
  return canAdministerLoop(isActor ? { ...app, samePerson: (owner) => isActor(owner) } : app, webhook, actor, true);
}

function withDefaultTimezone(schedule: CronSchedule, cap: CapabilityClaims): CronSchedule {
  if (schedule.cron === undefined || schedule.timezone !== undefined) return schedule;
  const tz = typeof cap.timezone === "string" && cap.timezone.trim() ? cap.timezone : DEFAULT_CRON_TIMEZONE;
  return { ...schedule, timezone: tz };
}

function hasCronPatchField(req: CronPatchRequest): boolean {
  return (
    req.runtime !== undefined ||
    req.title !== undefined ||
    req.action !== undefined ||
    req.text !== undefined ||
    req.schedule !== undefined ||
    req.enabled !== undefined ||
    req.archived !== undefined ||
    req.unfurlLinks !== undefined ||
    req.session !== undefined ||
    req.script !== undefined
  );
}

function conversationSessionRef(
  capability: Pick<CapabilityClaims, "threadRef" | "origin" | "scopeId">,
  cronScopeId: string,
): string | undefined {
  const background = capability.origin !== undefined && capability.origin !== "conversation";
  return background || capability.scopeId !== cronScopeId ? undefined : capability.threadRef;
}

function cronPatchChanges(before: Cron, patch: CronPatch): boolean {
  return (Object.entries(patch) as Array<[keyof CronPatch, unknown]>).some(
    ([key, value]) => key !== "expectedAuthority" && !isDeepStrictEqual(before[key as keyof Cron], value),
  );
}

function patchFromCronPatchRequest(
  before: Cron,
  req: CronPatchRequest,
  capability: CapabilityClaims,
): CronPatch | ControlErr<"bad_request"> {
  if (!hasCronPatchField(req)) {
    return {
      ok: false,
      code: "bad_request",
      message: CRON_PATCH_NOTHING_TO_CHANGE,
    };
  }
  if (req.action !== undefined && req.text !== undefined) {
    return { ok: false, code: "bad_request", message: "provide either task or text, not both" };
  }
  if (req.unfurlLinks !== undefined && !before.destination) {
    return {
      ok: false,
      code: "bad_request",
      message: "unfurlLinks can only be set on a cron with a delivery destination",
    };
  }
  const sessionRef = req.session ? conversationSessionRef(capability, before.ownerScopeId) : undefined;
  if (req.session && !sessionRef) {
    return {
      ok: false,
      code: "bad_request",
      message: "session:true needs a live conversation in the cron's own scope to tie it to",
    };
  }
  let runtime = req.runtime;
  if (runtime === undefined && req.text !== undefined && before.runtime) runtime = null;
  return {
    ...(req.session !== undefined && sessionRef !== before.sessionRef ? { sessionRef: sessionRef ?? null } : {}),
    ...(runtime !== undefined ? { runtime } : {}),
    ...(req.title !== undefined ? { title: req.title } : {}),
    ...(req.action !== undefined
      ? { action: req.action, ...(before.message !== undefined ? { message: null } : {}) }
      : {}),
    ...(req.text !== undefined ? { message: req.text, ...(before.action !== undefined ? { action: null } : {}) } : {}),
    ...(req.schedule !== undefined ? { schedule: withDefaultTimezone(req.schedule, capability) } : {}),
    ...(req.enabled !== undefined ? { enabled: req.enabled } : {}),
    ...(req.archived !== undefined ? { archived: req.archived } : {}),
    ...(req.unfurlLinks !== undefined && before.destination
      ? { destination: withSlackUnfurlOption(before.destination, req.unfurlLinks) }
      : {}),
  };
}

export function createControlService(app: App, scheduler?: Scheduler): ControlService {
  async function watchOrigins(capability: CapabilityClaims, ref?: string) {
    if (!ref) return [];
    if (!isSubagentThreadRef(ref) || !capability.personAuthority || capability.botActor || capability.externalSlack)
      return [ref];
    const parent = await app.delegatedWatchOrigin(capability);
    if (!parent) {
      swallow("auto-pilot: unresolved delegated watch origin", "No verified accessible parent conversation");
      return null;
    }
    return parent === ref ? [ref] : [ref, parent];
  }
  const notifyEdit = (
    cron: Cron,
    cap: CapabilityClaims,
    changeSummary: string[],
    detail?: CronEditDetail,
  ): Promise<void> =>
    notifyOwnerOfCronEdit(app, {
      cron,
      editorId: cap.actorId,
      changeSummary,
      ...(detail ? { detail } : {}),
    });
  const trialIn =
    (cron: ScriptTrialCron, capability: CapabilityClaims) =>
    async (script: CronScript): Promise<string | undefined> => {
      if (!scheduler) return "the scheduler isn't running here, so a cron's script can't be tried";
      const audience = cronTrialAudience(cron, capability);
      if (audience === "wrong_room") return "change this script in the cron's own room";
      if (audience === "wrong_persona") return "change this script in your DM or an internal room using this persona";
      const run = await scheduler.trialScript(cron, script);
      if (run.status === "silent" && run.scriptVerdict) return undefined;
      return scriptTrialRefusal(run.reason ?? run.status, audience === "show" ? run.reply : undefined);
    };
  const inInternalRoom = async (capability: CapabilityClaims) =>
    (await app.authorizesCapabilityScope(scopeAuthorizationClaims(capability))) &&
    (await app.roomAudience(capability)).internalRoom;
  const roomAudience = async (capability: CapabilityClaims): Promise<ResolvedRoomAudience> => {
    if (!(await app.authorizesCapabilityScope(scopeAuthorizationClaims(capability)))) {
      return { internalRoom: false, inOwnPrivate: false, publicRoom: true, members: [] };
    }
    const { directoryByPrincipal: _dir, ...resolved } = await resolveRoomAudience(
      app,
      capability,
      "control: room audience directory lookup",
    );
    return resolved;
  };
  async function authorizedCron(
    id: string,
    capability: CapabilityClaims,
    allowOwnFire = false,
    mayChange: typeof retiresCron = administersCron,
  ): Promise<ControlOk<{ cron: Cron; ownFire: boolean }> | ControlErr<"not_found" | "forbidden">> {
    const ownFire = allowOwnFire && capability.threadRef?.startsWith(`cron:${id}:fire:`) === true;
    const allowed = ownFire
      ? await app.authorizesCapabilityScope(scopeAuthorizationClaims(capability))
      : await inInternalRoom(capability);
    if (!allowed) return { ok: false, code: "not_found", message: `no cron ${id}` };
    const cron = await app.getCron(id);
    if (!cron) return { ok: false, code: "not_found", message: `no cron ${id}` };
    if (!(await mayChange(app, cron, capability))) return { ok: false, code: "forbidden", message: "not your cron" };
    return { ok: true, cron, ownFire };
  }
  async function authorizedCronRun(id: string, capability: CapabilityClaims) {
    const auth = await authorizedCron(id, capability);
    if (!auth.ok || parseScopeId(auth.cron.ownerScopeId).kind !== "personal") return auth;
    if (
      capability.audienceScopeId !== auth.cron.ownerScopeId ||
      !selfReadAudience(capability, capability.actorId).inOwnPrivate
    )
      return {
        ok: false,
        code: "forbidden",
        message: "Use the cron owner's private conversation for runs and run history.",
      } as const;
    return auth;
  }
  async function authorizedWebhook(
    id: string,
    capability: CapabilityClaims,
  ): Promise<ControlOk<{ webhook: Webhook }> | ControlErr<"not_found" | "forbidden">> {
    if (!(await inInternalRoom(capability))) return { ok: false, code: "not_found", message: `no webhook ${id}` };
    const webhook = await app.getWebhook(id);
    if (!webhook) return { ok: false, code: "not_found", message: `no webhook ${id}` };
    if (!(await administersWebhook(app, webhook, capability)))
      return { ok: false, code: "forbidden", message: "not your webhook" };
    return { ok: true, webhook };
  }
  return {
    inInternalRoom,
    roomAudience,
    async createCron(tenant, req, capability, enrollment): Promise<CronCreateResult> {
      const tenantId = explicitTenantId(tenant);
      if (capability.tenant !== undefined && capability.tenant !== tenantId)
        return { ok: false, code: "forbidden", message: "cron capability tenant mismatch" };
      if (!(await inInternalRoom(capability)))
        return { ok: false, code: "forbidden", message: "creating a cron requires an all-internal conversation" };
      if (req.action === undefined && req.text === undefined) {
        return { ok: false, code: "bad_request", message: "task (what to do) or text (exact text to send) required" };
      }
      if (req.action !== undefined && req.text !== undefined) {
        return { ok: false, code: "bad_request", message: "provide either task or text, not both" };
      }
      const script = req.script ? cronScriptFrom(req.script, req) : undefined;
      if (typeof script === "string") return { ok: false, code: "bad_request", message: script };
      const hasParticipants = Array.isArray(req.participants);
      const wantsGroup = hasParticipants && req.participants!.length > 0;
      const wantsPersonal = req.scope === "personal";
      if (
        [req.recipient !== undefined, req.channel !== undefined, wantsGroup, wantsPersonal].filter(Boolean).length > 1
      ) {
        return {
          ok: false,
          code: "bad_request",
          message:
            'specify at most one of scope:"personal", recipient (a teammate), channel, or participants (a group DM)',
        };
      }
      if (wantsPersonal && req.destinationKey !== undefined) {
        return {
          ok: false,
          code: "bad_request",
          message: 'scope:"personal" runs at your own scope — it can\'t also take a destinationKey',
        };
      }

      let destination: Destination | undefined;
      let ownerScopeId = capability.scopeId;
      let resolvedRecipient: { principalId: string; displayName: string } | undefined;
      let resolvedChannel: { channelId: string; name: string } | undefined;
      let resolvedGroup: { groupId: string } | undefined;

      if (wantsPersonal) {
        destination = principalDestination(capability.actorId, capability.actorId);
        ownerScopeId = destination.audienceScopeId ?? ownerScopeId;
      } else if (req.recipient !== undefined || req.channel !== undefined || hasParticipants) {
        const r = await app.resolveReachTarget(
          {
            ...(req.recipient !== undefined ? { recipient: req.recipient } : {}),
            ...(req.channel !== undefined ? { channel: req.channel } : {}),
            ...(hasParticipants ? { participants: req.participants } : {}),
          },
          capability.actorId,
        );
        if (!r.ok) {
          let code:
            | "bad_request"
            | "recipient_not_found"
            | "ambiguous_recipient"
            | "channel_not_found"
            | "ambiguous_channel"
            | "group_not_found"
            | "not_a_member"
            | "identity_unverified" = "bad_request";
          const RESOLVER_CODES = new Set(["recipient_not_found", "ambiguous_recipient", "group_not_found"]);
          if (RESOLVER_CODES.has(r.error)) {
            code = r.error as typeof code;
          } else if (r.status === 404) {
            if (req.recipient !== undefined) code = "recipient_not_found";
            else code = wantsGroup ? "group_not_found" : "channel_not_found";
          } else if (r.status === 409) {
            code = req.recipient !== undefined ? "ambiguous_recipient" : "ambiguous_channel";
          } else if (r.status === 403) {
            code = r.error === "identity_unverified" ? "identity_unverified" : "not_a_member";
          }
          return {
            ok: false,
            code,
            message:
              r.error === "not_a_member" && req.channel !== undefined
                ? "I can only schedule posts to a private channel you're in"
                : r.message,
            ...(r.candidates
              ? {
                  candidates: r.candidates.map((c) => ({
                    id: c.principalId ?? c.channelId ?? "",
                    label: c.displayName ?? c.name ?? "",
                  })),
                }
              : {}),
          };
        }
        destination = r.destination;
        if (r.recipient) resolvedRecipient = r.recipient;
        if (r.channel) {
          resolvedChannel = r.channel;
          ownerScopeId = r.destination.audienceScopeId ?? ownerScopeId;
        }
        if (r.group) {
          resolvedGroup = r.group;
          ownerScopeId = r.destination.audienceScopeId ?? ownerScopeId;
        }
      } else {
        const resolved = resolveCapabilityDestination(capability, req.destinationKey);
        if (!resolved.ok) {
          return {
            ok: false,
            code: "unknown_destination",
            message: "destinationKey is not one of the destinations available for this conversation",
          };
        }
        destination = resolved.destination;
      }

      if (req.unfurlLinks !== undefined && !destination) {
        return {
          ok: false,
          code: "bad_request",
          message: "unfurlLinks can only be set on a cron with a delivery destination",
        };
      }
      if (destination) destination = withSlackUnfurlOption(destination, req.unfurlLinks);
      const inDm =
        !wantsPersonal &&
        !resolvedRecipient &&
        parseScopeId(destination?.audienceScopeId ?? ownerScopeId).kind === "personal";
      const home = await personaOwner(app, capability, req.persona, inDm, "cron");
      if (typeof home === "object") return home;
      if (home) {
        ownerScopeId = home;
        destination ??= principalDestination(capability.actorId, capability.actorId);
      }

      const input: CreateCronInput = {
        ...(enrollment ? { watchCreatedAt: enrollment.watchCreatedAt, watchedHeadSha: enrollment.watchedHeadSha } : {}),
        ...(req.watchKey !== undefined ? { watchKey: req.watchKey } : {}),
        ...(req.watchSubmitSha !== undefined ? { watchSubmitSha: req.watchSubmitSha } : {}),
        schedule: withDefaultTimezone(req.schedule, capability),
        ...(req.runtime !== undefined ? { runtime: req.runtime } : {}),
        ...(req.action !== undefined ? { action: req.action } : {}),
        ...(req.text !== undefined ? { message: req.text } : {}),
        owner: capability.actorId,
        createdBy: capability.actorId,
        ownerScopeId,
        ...(capability.botActor ? { botActor: true } : {}),
        ...(typeof req.title === "string" ? { title: req.title } : {}),
        ...(destination ? { destination } : {}),
        ...(script ? { script } : {}),
      };
      const sessionRef = conversationSessionRef(capability, ownerScopeId);
      if (sessionRef && req.session !== false) input.sessionRef = sessionRef;
      try {
        const cron = await app.createCron(input, trialIn(input, capability), {
          tenant,
          sessionRefs: async () => {
            const origin = await watchOrigins(capability, sessionRef);
            if (origin === null)
              throw new Error(
                "Cannot verify the originating conversation. Hand this task back to the parent for scheduling.",
              );
            return origin;
          },
          distinctFromWatchIds: req.distinctFromWatchIds,
        });
        return {
          ok: true,
          cron,
          ...(resolvedRecipient ? { recipient: resolvedRecipient } : {}),
          ...(resolvedChannel ? { channel: resolvedChannel } : {}),
          ...(resolvedGroup ? { group: resolvedGroup } : {}),
        };
      } catch (e) {
        if (enrollment) throw e;
        return { ok: false, code: "cron_create_failed", message: errMessage(e) };
      }
    },

    async listCrons(capability, tenant) {
      if (!(await inInternalRoom(capability))) return { crons: [], visible: [] };
      const { visible } = await app.listCronsForViewer(capability.actorId);
      const all = await app.listCrons();
      const admits = await app.cronAdministration(tenant, capability, all);
      const administered = all.filter((_, i) => admits[i]).map(withSharing(all));
      const ids = new Set(administered.map((c) => c.id));
      return { crons: administered, visible: visible.filter((c) => !ids.has(c.id)) };
    },

    async getCron(id, capability) {
      if (!(await inInternalRoom(capability))) return { ok: false, code: "not_found", message: `no cron ${id}` };
      const cron = await app.getCron(id);
      if (!cron) return { ok: false, code: "not_found", message: `no cron ${id}` };
      if (await administersCron(app, cron, capability)) {
        const watchHere =
          cron.watchKey &&
          isPullKey(cron.watchKey) &&
          cron.sessionRef &&
          cron.owner === capability.actorId &&
          !!cron.botActor === !!capability.botActor &&
          (await watchOrigins(capability, conversationSessionRef(capability, cron.ownerScopeId)))?.includes(
            cron.sessionRef,
          );
        return { ok: true, cron: await app.cronSharing(cron), ...(watchHere ? { watchHere: true } : {}) };
      }
      const { visible } = await app.listCronsForViewer(capability.actorId);
      if (visible.some((c) => c.id === id)) return { ok: true, cron };
      return { ok: false, code: "forbidden", message: "not your cron" };
    },

    async getCronRuns(id, req, capability) {
      const auth = await authorizedCronRun(id, capability);
      if (!auth.ok) return auth;
      const { cron } = auth;
      if (req.limit !== undefined && (!Number.isSafeInteger(req.limit) || req.limit < 1)) {
        return { ok: false, code: "bad_request", message: "limit must be a positive integer" };
      }
      const { runs, total } = await app.listCronFires(id, req.limit !== undefined ? { limit: req.limit } : {});
      return { ok: true, cron, runs, total };
    },

    async patchCron(id, req, capability) {
      const rewritesTask = req.action !== undefined || req.text !== undefined;
      const changesInstructions = rewritesTask || req.script !== undefined;
      const auth = await authorizedCron(
        id,
        capability,
        false,
        changesInstructions ? canAdministerCron : administersCron,
      );
      if (!auth.ok) return auth;
      const before = auth.cron;
      const patch = patchFromCronPatchRequest(before, req, capability);
      if ("ok" in patch) return patch;
      if (req.script !== undefined && !(await ownsCron(app, before, capability.actorId)))
        return { ok: false, code: "forbidden", message: "only the cron's owner can change its script" };
      if (req.script) {
        const script = cronScriptFrom(req.script, before, req);
        if (typeof script === "string") return { ok: false, code: "bad_request", message: script };
        patch.script = script;
      } else if (before.script && (req.script === null || req.text !== undefined)) patch.script = null;
      if (changesInstructions) Object.assign(patch, await cronTaskRewrite(app, before, capability));
      if (!cronPatchChanges(before, patch)) return { ok: true, cron: before };
      try {
        const cron = await app.updateCron(id, patch, capability, trialIn(before, capability));
        if (!cron) return { ok: false, code: "not_found", message: `no cron ${id}` };
        const changeSummary: string[] = [];
        if (req.runtime !== undefined) changeSummary.push("runtime");
        if (req.title !== undefined) changeSummary.push("title");
        if (req.action !== undefined || req.text !== undefined) changeSummary.push("task");
        if (patch.owner !== undefined) changeSummary.push("owner");
        if (req.schedule !== undefined) changeSummary.push("schedule");
        if (req.enabled !== undefined) changeSummary.push(`enabled=${req.enabled}`);
        if (req.archived !== undefined) changeSummary.push(`archived=${req.archived}`);
        if (req.unfurlLinks !== undefined) changeSummary.push(`unfurlLinks=${req.unfurlLinks}`);
        if (patch.script !== undefined) changeSummary.push("script");
        if (req.session !== undefined)
          changeSummary.push(req.session ? "tied to a session" : "untied from its session");
        const detail: CronEditDetail = {
          before,
          ...(req.schedule !== undefined ? { schedule: withDefaultTimezone(req.schedule, capability) } : {}),
        };
        await notifyEdit({ ...cron, owner: before.owner }, capability, changeSummary, detail);
        return { ok: true, cron };
      } catch (e) {
        return { ok: false, code: "cron_update_failed", message: errMessage(e) };
      }
    },

    async noteCron(id, text, capability) {
      const flattened = flatText(text);
      if (!flattened)
        return { ok: false, code: "bad_request", message: "the note is empty — say what the next fire should know" };
      const length = [...flattened].length;
      if (length > CRON_FIRE_NOTE_MAX_CHARS) {
        return {
          ok: false,
          code: "bad_request",
          message: `the note is ${length} chars — the cap is ${CRON_FIRE_NOTE_MAX_CHARS}. Trim it to the outcome plus what the next fire must know; publish longer state to this conversation's Files with the upload helper listed in GET /v1/apis, verify success, and put the file ID in the note for GET /v1/files/:id/content. If publication is unavailable, report it and retain needed local state on a scoped computer.`,
        };
      }
      if (echoesCronContextMarkers(flattened)) {
        return {
          ok: false,
          code: "bad_request",
          message: "the note can't include the cron runtime context markers — write a plain report instead",
        };
      }
      const auth = await authorizedCron(id, capability, true);
      if (!auth.ok) return auth;
      const { cron, ownFire } = auth;
      if (cron.archived) {
        return {
          ok: false,
          code: "bad_request",
          message: `cron ${id} is archived — its fires won't run, so a note would never be read`,
        };
      }
      if (!cronFireReadsNotes(cron)) {
        return {
          ok: false,
          code: "bad_request",
          message: `cron ${id}'s fires don't read shift-change notes (it is loop-backed, one-shot, or runs a raw !run/!scratch task) — publish durable handoff state to this conversation's Files with the upload helper listed in GET /v1/apis and verify success. Keep the published file ID in the consuming workflow for GET /v1/files/:id/content; these fires cannot recover it from a note. If publication is unavailable, report it and retain needed local state on a scoped computer.`,
        };
      }
      const fireEntry = ownFire ? await app.latestCronFireForThread(id, capability.threadRef!) : undefined;
      const outcome = await app.setCronFireNote(
        id,
        {
          text: flattened,
          at: fireEntry?.firedAt ?? Date.now(),
          ...(ownFire ? {} : { by: capability.actorId }),
        },
        capability,
      );
      if (outcome === "missing") return { ok: false, code: "not_found", message: `no cron ${id}` };
      if (outcome === "applied" && !ownFire) await notifyEdit(cron, capability, ["note"]);
      return { ok: true, applied: outcome === "applied" };
    },

    async deleteCron(id, capability) {
      const auth = await authorizedCron(id, capability, false, retiresCron);
      if (!auth.ok) return auth;
      await app.deleteCron(id, capability);
      await notifyEdit(auth.cron, capability, ["deleted"]);
      return { ok: true };
    },

    async setCronEnabled(id, enabled, capability) {
      const auth = await authorizedCron(id, capability, false, enabled ? administersCron : retiresCron);
      if (!auth.ok) return auth;
      if (auth.cron.enabled === enabled) return { ok: true, cron: auth.cron };
      await app.setCronEnabled(id, enabled);
      await notifyEdit(auth.cron, capability, [`enabled=${enabled}`]);
      const after = await app.getCron(id);
      return { ok: true, cron: after ?? auth.cron };
    },

    async runCron(id, capability) {
      const auth = await authorizedCronRun(id, capability);
      if (!auth.ok) return auth;
      const { cron } = auth;
      if (!scheduler)
        return {
          ok: false,
          code: "unavailable",
          message: "the scheduler isn't running here, so a cron can't be fired on demand",
        };
      if (cron.archived || !cron.enabled)
        return {
          ok: false,
          code: "bad_request",
          message: `cron ${id} is ${cron.archived ? "archived" : "paused"} — enable it before firing it on demand`,
        };
      const result = await scheduler.runNow(id);
      if (!result.started) {
        const refusal = describeRunNowRefusal(id, result)!;
        return { ok: false, code: refusal.error, message: refusal.message };
      }
      return { ok: true, fireKey: result.fireKey };
    },

    async retargetCron(id, destinationKey, capability) {
      const auth = await authorizedCron(id, capability);
      if (!auth.ok) return auth;
      const { cron } = auth;
      const resolved = resolveCapabilityDestination(capability, destinationKey);
      if (!resolved.ok) {
        return {
          ok: false,
          code: "unknown_destination",
          message: "destinationKey is not one of the destinations available for this conversation",
        };
      }
      if (isDeepStrictEqual(cron.destination, resolved.destination)) return { ok: true, cron };
      const updated = await app.setCronDestination(id, resolved.destination, capability);
      const destLabel = capability.destinations?.find((d) => d.key === destinationKey)?.label;
      await notifyEdit(cron, capability, ["destination"], destLabel ? { destinationLabel: destLabel } : undefined);
      return { ok: true, cron: updated ?? cron };
    },

    async createWebhook(req, capability, publicBase, signOff = unsigned): Promise<WebhookCreateResult> {
      if (!carriesPersonAuthority(capability))
        return { ok: false, code: "forbidden", message: "registering a webhook needs its owner's own authority" };
      if (!(await inInternalRoom(capability)))
        return { ok: false, code: "forbidden", message: "registering a webhook requires an all-internal conversation" };
      const resolved = resolveCapabilityDestination(capability, req.destinationKey);
      if (!resolved.ok) {
        return {
          ok: false,
          code: "unknown_destination",
          message: "destinationKey is not one of the destinations available for this conversation",
        };
      }
      const home = await personaOwner(app, capability, req.persona ?? null, false, "webhook");
      if (typeof home === "object") return home;
      const input: CreateWebhookInput = {
        ...(req.title !== undefined ? { title: req.title } : {}),
        action: req.action,
        verification: req.verification,
        owner: capability.actorId,
        createdBy: capability.actorId,
        ownerScopeId: home ?? capability.scopeId,
        ...(req.filters?.length ? { filters: req.filters } : {}),
        ...(resolved.destination ? { destination: resolved.destination } : {}),
      };
      const key = `webhook:${JSON.stringify([req, input])}`;
      if (!(await signOff(webhookSignOff(input, home, key))))
        return { ok: false, code: "approval_required", message: SIGN_OFF_PENDING };
      try {
        const webhook = await app.createWebhook(input);
        const incomingPath = `/v1/webhooks/incoming/${webhook.id}`;
        const base = publicBase ? publicBase.replace(/\/$/, "") : "";
        return {
          ok: true,
          webhook,
          url: base ? `${base}${incomingPath}` : incomingPath,
          ...(webhook.verification.secret ? { secret: webhook.verification.secret } : {}),
        };
      } catch (e) {
        return { ok: false, code: "webhook_create_failed", message: errMessage(e) };
      }
    },

    async listWebhooks(capability) {
      if ("scopeId" in capability && !(await inInternalRoom(capability))) return [];
      const all = await app.listWebhooks();
      const allowed = await app.loopAdministration(capability, all, true);
      return all.filter((_webhook, index) => allowed[index]);
    },

    async listWebhookEvents(id, capability) {
      const auth = await authorizedWebhook(id, capability);
      if (!auth.ok) return auth;
      return { ok: true, events: await app.listWebhookEvents(auth.webhook.id, capability.actorId) };
    },

    async setWebhookEnabled(id, enabled, capability) {
      const auth = await authorizedWebhook(id, capability);
      if (!auth.ok) return auth;
      await app.setWebhookEnabled(id, enabled);
      return { ok: true };
    },

    async disableWebhook(id, capability) {
      return this.setWebhookEnabled(id, false, capability);
    },

    async updateWebhook(id, patch, capability) {
      const invalid = validateWebhookPatch(patch);
      if (invalid) return invalid;
      const auth = await authorizedWebhook(id, capability);
      if (!auth.ok) return auth;
      return applyWebhookEdit(app, auth.webhook, patch, capability);
    },

    readSoul(capability) {
      const { effectiveSoul, soul, soulVersion } = app.getSoul(capability.scopeId, {
        actorId: capability.actorId,
        ownScopeBotWork: isOwnScopeBotWork(capability),
      });
      return { effectiveSoul, soul, soulVersion };
    },

    async writeSoul(content, capability, expectedVersion) {
      try {
        const version = await app.updateSoul(capability.scopeId, content, capability.actorId, {
          botActor: capability.botActor === true,
          expectedVersion,
          sessionId: capability.sessionId,
        });
        return { ok: true, version };
      } catch (e) {
        return {
          ok: false,
          code: soulWriteFailureCode(e),
          message: errMessage(e),
        };
      }
    },

    async shareAccess(type, id, capability, tenant): Promise<ShareAccessResult> {
      const home = await app.getArtifactHome(tenant, type, id);
      if (!home || !(await inShareAudience(app, type, home, capability)))
        return { ok: false, code: "not_found", message: `no ${ARTIFACT_NOUN[type]} "${id}"` };
      const cron = type === "cron" ? await app.getCron(home.id) : null;
      if (!(await canShareArtifact(app, type, home, cron, capability)))
        return {
          ok: false,
          code: "forbidden",
          message: `only someone who manages this ${ARTIFACT_NOUN[type]} can see and change who it is shared with`,
        };
      const [canSetPublic, baseAccess] = await Promise.all([
        type === "deploy"
          ? app.canSetAppPublic(home.id, { createdBy: capability.actorId, botActor: capability.botActor })
          : Promise.resolve(false),
        type === "deploy" ? app.appGrantees(home.id) : app.grantees(tenant, home.ownerScopeId, home.grantRef),
      ]);
      return {
        ok: true,
        type,
        id: home.id,
        owner: home.ownerScopeId,
        offers: shareOffers(type, home, canSetPublic),
        access: [
          ...baseAccess,
          ...(cron ? await app.cronCopies(cron.id) : []).map((c) => ({
            scope: scopeId("personal", c.owner),
            permission: "read" as const,
            status: c.status,
          })),
        ],
      };
    },

    async shareArtifact(req, capability, signOff = unsigned): Promise<ShareArtifactResult> {
      const personAuthority = carriesPersonAuthority(capability);
      if (req.type === "deploy" && !personAuthority)
        return { ok: false, code: "forbidden", message: "changing who can reach an app needs its owner's authority" };
      const permission: Permission = req.permission === "write" ? "write" : "read";
      const remove = req.permission === "none";
      const notify = { notify: req.notify };
      const tenant = ambientTenant();
      const home = await app.getArtifactHome(tenant, req.type, req.id);
      if (!home || !(await inShareAudience(app, req.type, home, capability)))
        return {
          ok: false,
          code: "not_found",
          message:
            req.type === "file"
              ? `no Files record "${req.id}"; put the file in Files first with the helper from GET /v1/files/upload-client, then share its ID`
              : `no ${req.type} "${req.id}"`,
        };
      const sourceWithheld =
        req.type === "skill"
          ? capability.botActor === true
          : (req.type === "file" || req.type === "meeting") && isOwnScopeBotWork(capability);
      if (!loadsScopeContext(capability.actorId, home.ownerScopeId, sourceWithheld))
        return {
          ok: false,
          code: "forbidden",
          message: "a Slack bot's work cannot share or move a person's own files or skills",
        };

      const target = await resolveArtifactTarget(app, req);
      if (target.kind === "invalid") return { ok: false, code: "bad_request", message: target.message };
      if (target.kind === "none")
        return { ok: false, code: "recipient_not_found", message: `no teammate matches "${String(req.recipient)}"` };
      if (target.kind === "ambiguous")
        return {
          ok: false,
          code: "ambiguous_recipient",
          message: "more than one teammate matches",
          candidates: target.candidates,
        };
      const toScope = target.scope;
      if (!loadsScopeContext(capability.actorId, toScope, capability.botActor === true))
        return {
          ok: false,
          code: "forbidden",
          message: "a Slack bot's work cannot share or move anything into a person's own library",
        };
      const toKind = parseScopeId(toScope).kind;
      const reachesTarget = async () =>
        (await app.belongsToScope(capability.actorId, toScope)) ||
        (req.type === "deploy" &&
          (toKind === "channel" || toKind === "group" || toKind === "team") &&
          (await asOrgAdmin(app, capability)));

      const isOrg = toKind === "org";
      const orgSkillCede = isOrg && req.type === "skill" && !remove;

      const cron = req.type === "cron" ? await app.getCron(home.id) : null;
      const copyTo =
        cron && deliversToOwner(cron) && toKind === "personal" && permission === "read" && !req.move
          ? parseScopeId(toScope).ref
          : undefined;
      if (!remove && permission === "write" && !shareOffers(req.type, home).manage)
        return {
          ok: false,
          code: "bad_request",
          message:
            req.type === "meeting"
              ? "a meeting can only be shared for viewing"
              : "a personal cron runs with your whole keychain, so it can't be shared for editing",
        };
      const ceding = !orgSkillCede || (personAuthority && (await app.administersScope(capability.actorId, toScope)));
      if (!ceding)
        return {
          ok: false,
          code: "forbidden",
          message: "only an org admin, or an org owner who manages the skill, can promote it org-wide",
        };
      const noun = ARTIFACT_NOUN[req.type];
      if (!(await canShareArtifact(app, req.type, home, cron, capability)))
        return { ok: false, code: "forbidden", message: `only someone who manages this ${noun} can share it` };
      if (req.move && !(await managesHome(app, req.type, home, capability)))
        return { ok: false, code: "forbidden", message: `only the ${noun}'s owner can move it; share it instead` };
      if (
        toScope === home.ownerScopeId &&
        !(await app.canManageArtifactHome(home.ownerScopeId, home.createdBy, capability.actorId))
      )
        return { ok: false, code: "forbidden", message: `only the ${noun}'s owner can change their own access` };
      if (
        !remove &&
        (toKind === "channel" || toKind === "group" || toKind === "team" || toKind === "persona") &&
        !(await reachesTarget())
      ) {
        return {
          ok: false,
          code: "forbidden",
          message:
            toKind === "persona"
              ? `you can't ${req.move ? "move" : "share"} into ${target.label} — you need write or owner access on that persona`
              : `you can't ${req.move ? "move" : "share"} into ${target.label} — you're not a member of that context`,
        };
      }
      const needsCard = (req.type === "deploy" && !remove) || orgSkillCede;
      if (needsCard) {
        const artifact = {
          artifact: `${noun} ${home.name || home.id}`,
          from: scopeLabel(home.ownerScopeId),
          to: scopeLabel(toScope),
        };
        let decision: typeof artifact &
          (
            | { operation: "promote"; rights: "publish or replace org-owned copy" }
            | ({ operation: "move" } & ReturnType<typeof appTransferPolicy>["disclosure"])
            | { operation: "share"; rights: Permission; notify: boolean; invite?: string }
          );
        if (orgSkillCede) decision = { ...artifact, operation: "promote", rights: "publish or replace org-owned copy" };
        else if (req.move)
          decision = {
            ...artifact,
            operation: "move",
            ...appTransferPolicy(home, toScope).disclosure,
          };
        else
          decision = {
            ...artifact,
            operation: "share",
            rights: permission,
            notify: req.notify !== false,
            ...(req.email && permission === "read" ? { invite: req.email } : {}),
          };
        const summary = orgSkillCede
          ? `Promote ${decision.artifact} org-wide`
          : await shareSummary(app, req, home, toScope, target.label);
        const key = `share:${JSON.stringify([req, home.id, home.ownerScopeId, toScope, decision])}`;
        if (!(await signOff({ summary, key, decision })))
          return { ok: false, code: "approval_required", message: SIGN_OFF_PENDING };
      }

      const shared = { type: req.type, id: home.id, target: { scope: toScope, label: target.label }, permission };
      try {
        if (copyTo && remove) await app.unshareCron(home.id, copyTo);
        if (copyTo && !remove) {
          const homeTarget = parseScopeId(cron!.destination?.audienceScopeId ?? cron!.ownerScopeId);
          if (homeTarget.kind === "personal" && (await app.samePerson(copyTo, homeTarget.ref)))
            return {
              ok: false,
              code: "bad_request",
              message: (await app.samePerson(copyTo, capability.actorId))
                ? "that cron is already yours"
                : "that cron already posts to their DM",
            };
          const { copy, existed, note } = await app.shareCron(home.id, copyTo, capability.actorId);
          return {
            ok: true,
            verb: "share",
            type: req.type,
            id: home.id,
            target: { scope: toScope, label: target.label },
            permission,
            copy: { id: copy.id, enabled: copy.enabled, existed, ...(note ? { note } : {}) },
          };
        }
        if (orgSkillCede) {
          const promoted = await app.promoteSkill(home.id, toScope, capability.actorId, personAuthority);
          return {
            ok: true,
            verb: "promote",
            type: req.type,
            id: promoted.id,
            target: { scope: toScope, label: target.label },
            permission,
          };
        }

        if (req.move) {
          const deployPersonTransfer = req.type === "deploy" && toKind === "personal" && personAuthority;
          if (!deployPersonTransfer && !(await reachesTarget())) {
            return {
              ok: false,
              code: "forbidden",
              message: `you can only move a ${req.type} into a context you belong to — to give it to a teammate, share it (a grant) instead`,
            };
          }
          if (
            req.type === "skill" &&
            !personAuthority &&
            (isMultiMemberSkillScope(home.ownerScopeId) || isMultiMemberSkillScope(toScope))
          ) {
            return { ok: false, code: "forbidden", message: SHARED_SKILL_REFUSAL };
          }
          await app.moveArtifactHome(tenant, req.type, home.id, toScope, capability.actorId);
          return { ok: true, verb: "move", ...shared };
        }

        const verb = remove ? "unshare" : "share";
        const invite =
          req.type === "deploy" && req.email !== undefined && permission === "read" && !remove
            ? await app.inviteToApp(
                home.id,
                req.email,
                { createdBy: capability.actorId, botActor: capability.botActor },
                notify,
              )
            : undefined;
        if (invite) return { ok: true, verb, ...shared, invitation: invite.invitation };
        if (remove) await app.revokeGrant(tenant, home.ownerScopeId, home.grantRef, toScope, capability.actorId);
        else
          await app.grant(
            tenant,
            {
              ownerScopeId: home.ownerScopeId,
              ref: home.grantRef,
              granteeScopeId: toScope,
              permission,
              grantedBy: capability.actorId,
            },
            notify,
          );
        return { ok: true, verb, ...shared };
      } catch (e) {
        if (e instanceof AdminError || (e instanceof DeployAccessError && e.code === "forbidden")) {
          return { ok: false, code: "forbidden", message: errMessage(e) };
        }
        if (e instanceof DeployAccessError) return { ok: false, code: e.code, message: errMessage(e) };
        return { ok: false, code: "share_failed", message: errMessage(e) };
      }
    },
  };
}

type ArtifactTarget =
  | { kind: "ok"; scope: ScopeId; label: string }
  | { kind: "none" }
  | { kind: "ambiguous"; candidates: Array<{ id: string; label: string }> }
  | { kind: "invalid"; message: string };

async function shareSummary(
  app: App,
  req: ShareArtifactRequest,
  home: ArtifactHome,
  toScope: ScopeId,
  label: string,
): Promise<string> {
  const subject = `${ARTIFACT_NOUN[req.type]} ${home.name ? JSON.stringify(home.name) : home.id}`;
  const { kind, ref } = parseScopeId(toScope);
  const audience =
    kind === "channel" || kind === "group"
      ? ((await app.channelName(ref).catch(swallowAs(`share card channel name ${toScope}`, undefined))) ?? label)
      : label;
  return `${req.move ? "Move" : "Share"} ${subject} ${req.move ? "to" : "with"} ${audience}`;
}

async function resolveArtifactTarget(app: App, req: ShareArtifactRequest): Promise<ArtifactTarget> {
  const r = await resolveShareTarget(
    app,
    { scope: req.scope, recipient: req.recipient, email: req.email },
    {
      allowEmail: req.type === "deploy" && !req.move,
      invalidScope: (scope) => `invalid scope "${scope}" — use "org" or a scope id like personal:<id> or channel:<id>`,
      targetRequired: 'a target is required: pass `toScope` ("org", a scope id, or a teammate\'s name)',
    },
  );
  return r.kind === "ambiguous"
    ? { kind: "ambiguous", candidates: r.candidates.map((c) => ({ id: c.principalId, label: c.displayName })) }
    : r;
}
