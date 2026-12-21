import { canAdministerLoop } from "../loop-administration.ts";
import { personaOwner } from "../../personas/persona-owner.ts";
import { LOOP_ICON_ERROR, validLoopIcon } from "../../loops/loop-store.ts";
import { boundLoopCron } from "../../loops/authority.ts";
import { actionApproved } from "../action-approval.ts";
import { carriesPersonAuthority } from "../artifact-share.ts";
import type { AdvisoryLock } from "../../persistence/advisory-lock.ts";
import type { Loop, LoopState, LoopTriageConfig } from "../../loops/types.ts";
import { ownPrivateConversation } from "../../directory/person.ts";
import { parseScopeId, scopeId, type ScopeId } from "../../types.ts";
import { asOrgAdmin, type CapabilityClaims } from "../../auth/capability-token.ts";
import type { LoopStore, CreateLoopInput, LoopPatch } from "../../loops/loop-store.ts";
import { DECISION_LEASE_MS, type LoopItemLedger } from "../../loops/item-ledger.ts";
import type { LoopOutputStore } from "../../loops/output-store.ts";
import type { ShipGrantStore } from "../../loops/ship-grant-store.ts";
import type { LoopFireService } from "../../loops/loop-fire.ts";
import { collectVitals } from "../../loops/governor.ts";
import { buildShipGrant, graduationAllowed, SHIP_GRANTS_DISABLED } from "../../loops/ship-gate.ts";
import { agentSourcePayload, consolidates, sortLedgerItems } from "../../loops/ledger-view.ts";
import { settleGroup } from "../../loops/triage.ts";
import type { CronStore } from "../../cron/cron-store.ts";
import { DEFAULT_CRON_TIMEZONE, userScheduleFromBody, validateUserSchedule } from "../../cron/schedule.ts";
import type { ScopedConfigStore } from "../../resolution/config-store.ts";
import { errMessage, reportFailure, swallow } from "../../util/errors.ts";
import { refuseImpersonated, refuseWithoutPerson, sendJson } from "../http.ts";
import { isObj, resolveCapabilityDestination } from "./shared.ts";
import { withActor, withInternalAudience, type ApiCtx, type Route } from "./route.ts";

export interface LoopServiceDeps {
  lock: AdvisoryLock;
  store: LoopStore;
  items: LoopItemLedger;
  outputs: LoopOutputStore;
  grants: ShipGrantStore;
  fire: LoopFireService;
  crons: CronStore;
  config: ScopedConfigStore;
}

interface ActingPrincipal {
  actorId: string;
  scopeId?: ScopeId;
  capability?: CapabilityClaims;
}

export async function inboxPreviewEnabled(deps: ApiCtx["deps"], principalId: string): Promise<boolean> {
  return (await deps.featureFlags.enabled("inbox_loops", scopeId("personal", principalId))) === true;
}

export function forInboxLoopsPeople(routes: Route<ApiCtx>[]): Route<ApiCtx>[] {
  return routes.map((route) => ({
    ...route,
    browser: route.browser ?? true,
    handle: async (ctx) => {
      if (ctx.actor && !(await inboxPreviewEnabled(ctx.deps, ctx.actor.p)))
        return sendJson(ctx.res, 403, { error: "feature_disabled" });
      return route.handle(ctx);
    },
  }));
}

export function actingPrincipal(ctx: ApiCtx): ActingPrincipal | null {
  if (ctx.capability)
    return { actorId: ctx.capability.actorId, scopeId: ctx.capability.scopeId as ScopeId, capability: ctx.capability };
  if (ctx.actor?.p) return { actorId: ctx.actor.p };
  const principalId = (ctx.url.searchParams.get("principalId") ?? "").trim();
  if (principalId) return { actorId: principalId };
  sendJson(ctx.res, 403, { error: "forbidden", message: "loops need an agent capability or a principalId" });
  return null;
}

export async function requireSignOff(ctx: ApiCtx, summary: string, personMay = false): Promise<boolean> {
  if (ctx.actor?.imp) {
    refuseImpersonated(ctx.res);
    return false;
  }
  if (ctx.capability) return (personMay && carriesPersonAuthority(ctx.capability)) || actionApproved(ctx, { summary });
  if (ctx.actor?.p) return true;
  sendJson(ctx.res, 403, {
    error: "approval_unavailable",
    message: "This step needs a signed-in person or an agent run.",
  });
  return false;
}

export async function loadAdministrable(
  ctx: ApiCtx,
): Promise<{ deps: LoopServiceDeps; loop: Loop; acting: ActingPrincipal } | null> {
  const deps = ctx.deps.loops;
  const acting = actingPrincipal(ctx);
  if (!acting) return null;
  const loop = await deps.store.get(ctx.params.id ?? "");
  if (!loop) {
    sendJson(ctx.res, 404, { error: "not_found", message: "no such loop" });
    return null;
  }
  if (
    !(await canAdministerLoop(ctx.app, loop, acting.capability ?? acting)) &&
    !(await asOrgAdmin(ctx.app, acting.capability ?? { actorId: acting.actorId }))
  ) {
    sendJson(ctx.res, 403, { error: "forbidden", message: "you may not administer this loop" });
    return null;
  }
  return { deps, loop, acting };
}

export function readableItems(ctx: ApiCtx, loop: Loop): boolean {
  if (!ctx.capability || parseScopeId(loop.ownerScopeId).kind !== "personal") return true;
  const { actorId, scopeId, audienceScopeId } = ctx.capability;
  if (loop.ownerScopeId === scopeId && ownPrivateConversation(actorId, scopeId, audienceScopeId)) return true;
  sendJson(ctx.res, 403, {
    error: "forbidden",
    message: "Personal loop items require the owner's private conversation.",
  });
  return false;
}

export async function loadOwnedLoop(ctx: ApiCtx, approval?: string) {
  const loaded = await loadAdministrable(ctx);
  if (!loaded) return null;
  if (ctx.actor?.imp) {
    refuseImpersonated(ctx.res);
    return null;
  }
  if (!(await ctx.app.samePerson(loaded.loop.owner, loaded.acting.actorId))) {
    sendJson(ctx.res, 403, { error: "forbidden", message: "Only the loop owner can direct its work." });
    return null;
  }
  if (ctx.capability && !ctx.capability.botActor && !carriesPersonAuthority(ctx.capability)) {
    if (!approval) {
      refuseWithoutPerson(ctx.res);
      return null;
    }
    if (!(await requireSignOff(ctx, approval))) return null;
  }
  return loaded;
}

export async function requireLoopAuthority(ctx: ApiCtx, deps: LoopServiceDeps, loop: Loop): Promise<boolean> {
  try {
    await boundLoopCron(loop, deps.crons);
  } catch (e) {
    sendJson(ctx.res, 409, { error: "authority_mismatch", message: errMessage(e) });
    return false;
  }
  return true;
}

const GATES = new Set(["auto", "hold"]);

function shipActionsFromBody(value: unknown): Loop["shipActions"] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const out: Loop["shipActions"] = [];
  for (const entry of value) {
    if (!isObj(entry) || typeof entry.action !== "string" || !entry.action.trim()) return null;
    const gate = entry.gate ?? "hold";
    if (typeof gate !== "string" || !GATES.has(gate)) return null;
    out.push({ action: entry.action.trim(), gate: gate as "auto" | "hold" });
  }
  return out;
}

type ParsedBody<T> = { value?: T; invalid?: string };

function positiveIntegers<K extends string>(
  value: Record<string, unknown>,
  keys: readonly K[],
  out: Partial<Record<K, number>>,
): K | undefined {
  for (const key of keys) {
    const raw = value[key];
    if (raw === undefined) continue;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) return key;
    out[key] = raw;
  }
  return undefined;
}

function governorFromBody(value: unknown): ParsedBody<Loop["governor"]> {
  const invalid = (field: string) => ({ invalid: `${field} has an invalid operational value` });
  if (value === undefined) return {};
  if (!isObj(value)) return invalid("governor");
  const governor: NonNullable<Loop["governor"]> = {};
  const invalidField = positiveIntegers(
    value,
    ["maxConsecutiveFailedFires", "returnRateMinDecisions", "maxQueueDepth", "maxQueueAgeMs", "staleFireMs"],
    governor,
  );
  if (invalidField) return invalid(invalidField);
  const maxReturnRate = value.maxReturnRate;
  if (maxReturnRate !== undefined) {
    if (typeof maxReturnRate !== "number" || !Number.isFinite(maxReturnRate) || maxReturnRate <= 0 || maxReturnRate > 1)
      return invalid("maxReturnRate");
    governor.maxReturnRate = maxReturnRate;
  }
  return { value: governor };
}

function capsFromBody(value: unknown): ParsedBody<Loop["caps"]> {
  if (value === undefined) return {};
  const caps: NonNullable<Loop["caps"]> = {};
  const invalidField = !isObj(value)
    ? "caps"
    : positiveIntegers(value, ["maxItemsPerFire", "maxConcurrentItems", "maxOpenOutputs", "maxItemAttempts"], caps);
  return invalidField ? { invalid: `${invalidField} must be a finite positive integer` } : { value: caps };
}

const TRIAGE_INSTRUCTIONS_MAX = 4000;

function triageFromBody(value: unknown): LoopTriageConfig | null | undefined {
  if (value === undefined) return undefined;
  if (!isObj(value)) return null;
  const config: LoopTriageConfig = {};
  for (const key of ["prioritize", "consolidate"] as const) {
    const raw = value[key];
    if (raw === undefined) continue;
    if (!isObj(raw) || typeof raw.enabled !== "boolean") return null;
    if (raw.instructions !== undefined && typeof raw.instructions !== "string") return null;
    const instructions = typeof raw.instructions === "string" ? raw.instructions.trim() : undefined;
    if (instructions !== undefined && instructions.length > TRIAGE_INSTRUCTIONS_MAX) return null;
    config[key] = { enabled: raw.enabled, ...(instructions !== undefined ? { instructions } : {}) };
  }
  return config;
}

async function createLoop(ctx: ApiCtx): Promise<void> {
  const deps = ctx.deps.loops;
  const acting = actingPrincipal(ctx);
  if (!acting) return;
  if (ctx.actor?.imp) return refuseImpersonated(ctx.res);
  if (ctx.capability && !ctx.capability.botActor && !(await requireSignOff(ctx, "Create a loop", true))) return;
  const b = isObj(ctx.body) ? ctx.body : {};
  if (b.icon !== undefined && !validLoopIcon(b.icon))
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: LOOP_ICON_ERROR,
    });
  if (typeof b.name !== "string" || !b.name.trim())
    return sendJson(ctx.res, 400, { error: "bad_request", message: "name required" });
  if (typeof b.playbook !== "string" || !b.playbook.trim())
    return sendJson(ctx.res, 400, { error: "bad_request", message: "playbook required" });
  if (typeof b.successCondition !== "string" || !b.successCondition.trim())
    return sendJson(ctx.res, 400, { error: "bad_request", message: "successCondition required" });
  const shipActions = shipActionsFromBody(b.shipActions);
  if (shipActions === null)
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: 'shipActions must be [{action, gate: "auto"|"hold"}]',
    });
  if (
    shipActions.some((policy) => policy.gate === "auto") &&
    !(await requireSignOff(ctx, "Create a loop that ships without holding for review"))
  )
    return;
  const { value: caps, invalid: invalidCaps } = capsFromBody(b.caps);
  const { value: governor, invalid: invalidGovernor } = governorFromBody(b.governor);
  const invalid = invalidCaps ?? invalidGovernor;
  if (invalid) return sendJson(ctx.res, 400, { error: "bad_request", message: invalid });
  let schedule;
  if (b.schedule !== undefined) {
    const defaultTimezone =
      typeof ctx.capability?.timezone === "string" && ctx.capability.timezone.trim()
        ? ctx.capability.timezone
        : DEFAULT_CRON_TIMEZONE;
    schedule = userScheduleFromBody(b.schedule, defaultTimezone);
    if (!schedule)
      return sendJson(ctx.res, 400, { error: "bad_request", message: "schedule must be a valid schedule object" });
    try {
      validateUserSchedule(schedule);
    } catch (e) {
      return sendJson(ctx.res, 400, { error: "bad_request", message: errMessage(e) });
    }
  }
  let destination;
  if (b.destinationKey !== undefined) {
    if (typeof b.destinationKey !== "string")
      return sendJson(ctx.res, 400, { error: "bad_request", message: "destinationKey must be a string" });
    if (!ctx.capability)
      return sendJson(ctx.res, 400, { error: "bad_request", message: "destinationKey requires an agent capability" });
    const resolved = resolveCapabilityDestination(ctx.capability, b.destinationKey);
    if (!resolved.ok || !resolved.destination)
      return sendJson(ctx.res, 400, { error: "bad_request", message: "destinationKey is not available" });
    if (!(await requireSignOff(ctx, "Create a loop that posts to a chosen destination", true))) return;
    destination = resolved.destination;
  }
  const home =
    typeof b.persona === "string"
      ? await personaOwner(ctx.app, acting.capability ?? acting, b.persona, false, "loop")
      : undefined;
  if (typeof home === "object")
    return sendJson(ctx.res, home.code === "forbidden" ? 403 : 400, { error: home.code, message: home.message });
  const ownerScopeId: ScopeId = home ?? scopeId("personal", acting.actorId);
  const input: CreateLoopInput = {
    owner: acting.actorId,
    createdBy: acting.actorId,
    ownerScopeId,
    ...(ctx.capability?.botActor ? { botActor: true } : {}),
    name: b.name,
    ...(b.icon !== undefined ? { icon: b.icon as string | null } : {}),
    playbook: b.playbook,
    successCondition: b.successCondition,
    shipActions,
    ...(typeof b.purpose === "string" && b.purpose.trim() ? { purpose: b.purpose.trim() } : {}),
    ...(Array.isArray(b.successChecks)
      ? { successChecks: b.successChecks.filter((c): c is string => typeof c === "string" && c.trim() !== "") }
      : {}),
    ...(caps && Object.keys(caps).length > 0 ? { caps } : {}),
    ...(governor && Object.keys(governor).length > 0 ? { governor } : {}),
    ...(schedule ? { schedule } : {}),
    ...(destination ? { destination } : {}),
  };
  let loop: Loop;
  let created: boolean;
  try {
    ({ loop, created } = await deps.store.create(input));
  } catch (e) {
    return sendJson(ctx.res, 400, { error: "loop_create_failed", message: errMessage(e) });
  }
  if (created && schedule) {
    let cronId: string | undefined;
    try {
      const cron = await deps.crons.create({
        owner: loop.owner,
        createdBy: loop.createdBy,
        ownerScopeId: loop.ownerScopeId,
        ...(loop.botActor ? { botActor: true } : {}),
        schedule,
        title: `Loop: ${loop.name}`,
        action: `fire loop ${loop.id}`,
        loopId: loop.id,
      });
      cronId = cron.id;
      loop = (await deps.store.update(loop.id, { cronId: cron.id })) ?? loop;
    } catch (e) {
      if (cronId) await deps.crons.delete(cronId).catch((error: unknown) => swallow("loop cron rollback", error));
      await deps.store.delete(loop.id);
      return sendJson(ctx.res, 400, { error: "loop_schedule_failed", message: errMessage(e) });
    }
  }
  return sendJson(ctx.res, 200, { loop, created });
}

async function listLoops(ctx: ApiCtx): Promise<void> {
  const deps = ctx.deps.loops;
  const acting = actingPrincipal(ctx);
  if (!acting) return;
  const all = await deps.store.list();
  const permissions = await ctx.app.loopAdministration(acting.capability ?? acting, all);
  const visible = all.filter((_loop, i) => permissions[i]);
  return sendJson(ctx.res, 200, { loops: visible });
}

async function triageAvailable(ctx: ApiCtx, loop: Loop): Promise<boolean> {
  return (await ctx.deps.featureFlags.enabled("loop_triage", scopeId("personal", loop.owner))) === true;
}

async function getLoop(ctx: ApiCtx): Promise<void> {
  const loaded = await loadAdministrable(ctx);
  if (!loaded) return;
  const { deps, loop } = loaded;
  if (!readableItems(ctx, loop)) return;
  const [items, outputs, grants, vitals, triage] = await Promise.all([
    deps.items.byLoop(loop.id),
    deps.outputs.byLoop(loop.id),
    deps.grants.byLoop(loop.id),
    collectVitals(loop, { items: deps.items, outputs: deps.outputs }, Date.now()),
    triageAvailable(ctx, loop),
  ]);
  return sendJson(ctx.res, 200, {
    loop,
    items: sortLedgerItems(items, loop).map((item) =>
      ctx.capability
        ? {
            ...item,
            ...(item.sourcePayload ? { sourcePayload: agentSourcePayload(item.sourcePayload, item.source) } : {}),
          }
        : item,
    ),
    outputs,
    grants,
    vitals,
    triageAvailable: triage,
  });
}

const STATES = new Set<LoopState>(["enabled", "paused", "quarantined", "archived"]);

async function patchLoop(ctx: ApiCtx): Promise<void> {
  const b = isObj(ctx.body) ? ctx.body : {};
  const stopping = Object.keys(b).length === 1 && (b.state === "paused" || b.state === "archived");
  const loaded = stopping ? await loadAdministrable(ctx) : await loadOwnedLoop(ctx, "Change a loop definition");
  if (!loaded) return;
  const { deps, loop, acting } = loaded;
  if (!(await requireLoopAuthority(ctx, deps, loop))) return;
  if (b.icon !== undefined && !validLoopIcon(b.icon))
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: LOOP_ICON_ERROR,
    });
  const patch: LoopPatch = {};
  if (typeof b.playbook === "string" && b.playbook.trim()) {
    patch.playbookEdit = {
      playbook: b.playbook,
      by: acting.actorId,
      ...(typeof b.note === "string" && b.note.trim() ? { note: b.note.trim() } : {}),
    };
  } else if (b.playbook !== undefined) {
    return sendJson(ctx.res, 400, { error: "bad_request", message: "playbook must be a non-empty string" });
  }
  if (typeof b.state === "string") {
    if (!STATES.has(b.state as LoopState))
      return sendJson(ctx.res, 400, {
        error: "bad_request",
        message: "state must be enabled|paused|quarantined|archived",
      });
    patch.state = b.state as LoopState;
    if (patch.state === "enabled" && (loop.state === "quarantined" || loop.state === "archived")) {
      if (!(await requireSignOff(ctx, `Re-enable loop "${loop.name}"`))) return;
      if (loop.state === "quarantined") {
        patch.quarantineClearedBy = acting.actorId;
        patch.quarantineClearedAt = Date.now();
      }
    }
  } else if (b.state !== undefined) {
    return sendJson(ctx.res, 400, { error: "bad_request", message: "state must be a string" });
  }
  Object.assign(patch, {
    ...(b.icon !== undefined ? { icon: b.icon } : {}),
    ...(typeof b.name === "string" && b.name.trim() ? { name: b.name } : {}),
    ...(typeof b.purpose === "string" ? { purpose: b.purpose } : {}),
    ...(typeof b.successCondition === "string" && b.successCondition.trim()
      ? { successCondition: b.successCondition }
      : {}),
    ...(Array.isArray(b.successChecks)
      ? { successChecks: b.successChecks.filter((c): c is string => typeof c === "string") }
      : {}),
  });
  const { value: governor, invalid: invalidGovernor } = governorFromBody(b.governor);
  if (invalidGovernor) return sendJson(ctx.res, 400, { error: "bad_request", message: invalidGovernor });
  if (governor !== undefined) patch.governor = governor;
  const shipActions = b.shipActions === undefined ? [] : shipActionsFromBody(b.shipActions);
  if (shipActions === null)
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: 'shipActions must be [{action, gate: "auto"|"hold"}]',
    });
  const existingGates = new Map(loop.shipActions.map((policy) => [policy.action, policy.gate]));
  if (
    shipActions.some((policy) => policy.gate === "auto" && existingGates.get(policy.action) !== "auto") &&
    !(await requireSignOff(ctx, `Let loop "${loop.name}" ship without holding for review`))
  )
    return;
  if (b.shipActions !== undefined) patch.shipActions = shipActions;
  const { value: caps, invalid: invalidCaps } = capsFromBody(b.caps);
  if (invalidCaps) return sendJson(ctx.res, 400, { error: "bad_request", message: invalidCaps });
  if (caps !== undefined) patch.caps = caps;
  const triage = triageFromBody(b.triage);
  if (triage === null)
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: `triage must be {prioritize?, consolidate?: {enabled: boolean, instructions?: string up to ${TRIAGE_INSTRUCTIONS_MAX} chars}}`,
    });
  if (triage !== undefined) {
    const enabling = Object.values(triage).some((setting) => setting?.enabled === true);
    if (enabling && !(await triageAvailable(ctx, loop)))
      return sendJson(ctx.res, 403, {
        error: "forbidden",
        message: "loop triage is not enabled for this loop's owner",
      });
    if (!(await requireSignOff(ctx, `Change triage for loop "${loop.name}"`, true))) return;
    patch.triage = triage;
  }
  if (b.destinationKey !== undefined) {
    if (b.destinationKey !== null && typeof b.destinationKey !== "string")
      return sendJson(ctx.res, 400, { error: "bad_request", message: "destinationKey must be a string or null" });
    if (!ctx.capability)
      return sendJson(ctx.res, 400, { error: "bad_request", message: "destinationKey requires an agent capability" });
    if (!(await requireSignOff(ctx, `Change where loop "${loop.name}" posts`, true))) return;
    if (b.destinationKey === null) {
      patch.destination = null;
    } else {
      const resolved = resolveCapabilityDestination(ctx.capability, b.destinationKey);
      if (!resolved.ok || !resolved.destination)
        return sendJson(ctx.res, 400, { error: "bad_request", message: "destinationKey is not available" });
      patch.destination = resolved.destination;
    }
  }
  const updated = Object.keys(patch).length > 0 ? await deps.store.update(loop.id, patch) : loop;
  if (!updated) return sendJson(ctx.res, 404, { error: "not_found", message: "no such loop" });
  if (patch.state !== undefined) {
    try {
      await syncLoopSchedule(deps, loop, patch.state);
    } catch (e) {
      return sendJson(ctx.res, 502, { error: "loop_schedule_failed", message: errMessage(e) });
    }
  }
  return sendJson(ctx.res, 200, { loop: updated ?? (await deps.store.get(loop.id)) });
}

export async function syncLoopSchedule(deps: LoopServiceDeps, loop: Loop, state: LoopState): Promise<void> {
  if (!loop.cronId) return;
  try {
    await deps.crons.setEnabled(loop.cronId, state === "enabled");
  } catch (e) {
    await deps.store
      .update(loop.id, { restore: loop })
      .catch((restoreErr: unknown) => reportFailure("loops: restore state after schedule failure", restoreErr));
    throw e;
  }
}

async function deleteLoop(ctx: ApiCtx): Promise<void> {
  const loaded = await loadAdministrable(ctx);
  if (!loaded) return;
  const { deps, loop } = loaded;
  if (loop.cronId && deps.crons) await deps.crons.delete(loop.cronId);
  await deps.grants.deleteByLoop(loop.id);
  await deps.items.deleteByLoop(loop.id);
  await deps.outputs.deleteByLoop(loop.id);
  await deps.store.delete(loop.id);
  return sendJson(ctx.res, 200, { ok: true });
}

async function previewLoopTriage(ctx: ApiCtx): Promise<void> {
  const loaded = await loadOwnedLoop(ctx);
  if (!loaded) return;
  const { deps, loop } = loaded;
  if (!(await requireLoopAuthority(ctx, deps, loop))) return;
  if (!(await triageAvailable(ctx, loop)))
    return sendJson(ctx.res, 404, { error: "not_found", message: "loop triage is not available" });
  const triage = triageFromBody(isObj(ctx.body) ? ctx.body.triage : undefined);
  if (!triage)
    return sendJson(ctx.res, 400, {
      error: "bad_request",
      message: `triage must be {prioritize?, consolidate?: {enabled: boolean, instructions?: string up to ${TRIAGE_INSTRUCTIONS_MAX} chars}}`,
    });
  if (!(await requireSignOff(ctx, `Preview triage for loop "${loop.name}"`, true))) return;
  try {
    const items = await deps.fire.previewTriage(loop, { ...loop.triage, ...triage });
    return sendJson(ctx.res, 200, { items });
  } catch (e) {
    return sendJson(ctx.res, 502, { error: "preview_failed", message: errMessage(e) });
  }
}

async function fireLoopNow(ctx: ApiCtx): Promise<void> {
  const loaded = await loadOwnedLoop(ctx);
  if (!loaded) return;
  const { deps, loop } = loaded;
  if (!(await requireLoopAuthority(ctx, deps, loop))) return;
  const fireKey = `loop:${loop.id}:manual:${Date.now()}`;
  void deps.fire
    .fire(loop.id, fireKey)
    .then((result) => {
      if (result.status === "failed")
        console.error("%s", `[loops] manual fire of ${loop.id} failed: ${result.note ?? ""}`);
    })
    .catch((e: unknown) => swallow(`manual fire of loop ${loop.id}`, e));
  return sendJson(ctx.res, 200, { ok: true, fireKey });
}

export function underLoopLifecycleLock(handler: (ctx: ApiCtx) => Promise<void>): (ctx: ApiCtx) => Promise<void> {
  return (ctx) =>
    ctx.capability
      ? handler(ctx)
      : ctx.deps.loops.lock.withLock(`loop-lifecycle:${ctx.params.id ?? ""}`, () => handler(ctx));
}

async function decideOutput(ctx: ApiCtx): Promise<void> {
  const loaded = await loadOwnedLoop(ctx);
  if (!loaded || !readableItems(ctx, loaded.loop)) return;
  const { deps, loop, acting } = loaded;
  if (!(await requireLoopAuthority(ctx, deps, loop))) return;
  if (!(await requireSignOff(ctx, `Decide a held output of loop "${loop.name}"`))) return;
  const b = isObj(ctx.body) ? ctx.body : {};
  const outputId = ctx.params.outputId ?? "";
  const note = typeof b.note === "string" && b.note.trim() ? b.note.trim() : undefined;
  const decisionMissing = async () => {
    const output = await deps.outputs.get(outputId);
    const item = output ? await deps.items.get(output.itemId) : null;
    if (item?.decisionToken && (item.decisionAt ?? 0) + DECISION_LEASE_MS > Date.now())
      return sendJson(ctx.res, 409, { error: "decision_in_progress" });
    return sendJson(ctx.res, 404, { error: "not_found", message: "no such ready output" });
  };
  if (b.decision === "ship" || b.decision === "shipped") {
    try {
      const shipped = await deps.fire.shipOutput(loop.id, outputId, acting.actorId, note);
      if (!shipped) return decisionMissing();
      const item = await deps.items.get(shipped.itemId);
      if (item && consolidates(loop))
        await settleGroup(deps.items, item).catch((e: unknown) => swallow("loop group settle", e));
      return sendJson(ctx.res, 200, { output: shipped });
    } catch (e) {
      return sendJson(ctx.res, 502, { error: "ship_failed", message: errMessage(e) });
    }
  }
  if (b.decision === "return" || b.decision === "returned") {
    if (!note)
      return sendJson(ctx.res, 400, { error: "bad_request", message: "a return needs a note for the next attempt" });
    const returned = await deps.fire.returnOutput(loop.id, outputId, acting.actorId, note);
    if (!returned) return decisionMissing();
    return sendJson(ctx.res, 200, { output: returned });
  }
  return sendJson(ctx.res, 400, { error: "bad_request", message: 'decision must be "shipped" or "returned"' });
}

async function graduateShipAction(ctx: ApiCtx): Promise<void> {
  const loaded = await loadOwnedLoop(ctx);
  if (!loaded) return;
  const { deps, loop, acting } = loaded;
  if (!(await requireLoopAuthority(ctx, deps, loop))) return;
  if (!(await requireSignOff(ctx, `Let loop "${loop.name}" ship an action without review from now on`))) return;
  const b = isObj(ctx.body) ? ctx.body : {};
  if (typeof b.shipAction !== "string" || !b.shipAction.trim())
    return sendJson(ctx.res, 400, { error: "bad_request", message: "shipAction required" });
  if (!loop.shipActions.some((policy) => policy.action === b.shipAction))
    return sendJson(ctx.res, 400, { error: "bad_request", message: "shipAction is not declared by this loop" });
  const modes = await deps.config.getApprovalGrantModesDurable(loop.ownerScopeId);
  if (!graduationAllowed(modes))
    return sendJson(ctx.res, 403, { error: "grant_refused", message: SHIP_GRANTS_DISABLED });
  const grant = await deps.grants.put(
    buildShipGrant({
      loopId: loop.id,
      shipAction: b.shipAction.trim(),
      actorId: acting.actorId,
      policyVersion: loop.policyVersion ?? 1,
      modes,
      ...(typeof b.label === "string" && b.label.trim() ? { label: b.label.trim() } : {}),
    }),
  );
  return sendJson(ctx.res, 200, { grant });
}

async function setAutopilot(ctx: ApiCtx): Promise<void> {
  const loaded = await loadOwnedLoop(ctx);
  if (!loaded) return;
  const { deps, loop, acting } = loaded;
  if (!(await requireLoopAuthority(ctx, deps, loop))) return;
  const b = isObj(ctx.body) ? ctx.body : {};
  if (typeof b.enabled !== "boolean")
    return sendJson(ctx.res, 400, { error: "bad_request", message: "enabled must be a boolean" });
  if (b.enabled) {
    if (!(await requireSignOff(ctx, `Turn on autopilot for loop "${loop.name}"`))) return;
    if (loop.state === "quarantined" || loop.state === "archived")
      return sendJson(ctx.res, 409, {
        error: "conflict",
        message: `cannot enable autopilot while loop is ${loop.state}`,
      });
    const modes = await deps.config.getApprovalGrantModesDurable(loop.ownerScopeId);
    if (!graduationAllowed(modes))
      return sendJson(ctx.res, 403, { error: "grant_refused", message: SHIP_GRANTS_DISABLED });
    const gatesChange = loop.shipActions.some((policy) => policy.gate !== "auto");
    const policyVersion = (loop.policyVersion ?? 1) + (gatesChange ? 1 : 0);
    const desiredGrants = loop.shipActions.map((policy) =>
      buildShipGrant({
        loopId: loop.id,
        shipAction: policy.action,
        actorId: acting.actorId,
        policyVersion,
        modes,
      }),
    );
    const existing = await deps.grants.byLoop(loop.id);
    for (const grant of desiredGrants) {
      if (!existing.some((candidate) => candidate.id === grant.id && candidate.revokedAt === undefined))
        await deps.grants.put(grant);
    }
    const updated = !gatesChange
      ? loop
      : ((await deps.store.update(loop.id, {
          shipActions: loop.shipActions.map((policy) => ({ ...policy, gate: "auto" })),
        })) ?? loop);
    return sendJson(ctx.res, 200, { loop: updated, grants: await deps.grants.byLoop(loop.id) });
  }
  const updated = loop.shipActions.every((policy) => policy.gate === "hold")
    ? loop
    : ((await deps.store.update(loop.id, {
        shipActions: loop.shipActions.map((policy) => ({ ...policy, gate: "hold" })),
      })) ?? loop);
  const grants = await deps.grants.byLoop(loop.id);
  for (const grant of grants) {
    if (grant.revokedAt === undefined) await deps.grants.revoke(grant.id, acting.actorId);
  }
  return sendJson(ctx.res, 200, { loop: updated, grants: await deps.grants.byLoop(loop.id) });
}

async function revokeShipGrant(ctx: ApiCtx): Promise<void> {
  const loaded = await loadAdministrable(ctx);
  if (!loaded) return;
  const { deps, loop, acting } = loaded;
  if (!(await requireSignOff(ctx, `Revoke a ship grant on loop "${loop.name}"`, true))) return;
  const grantId = ctx.params.grantId ?? "";
  const grant = await deps.grants.get(grantId);
  if (!grant || grant.loopId !== loop.id)
    return sendJson(ctx.res, 404, { error: "not_found", message: "no such ship grant" });
  const revoked = await deps.grants.revoke(grantId, acting.actorId);
  return sendJson(ctx.res, 200, { grant: revoked });
}

const routes = withActor<ApiCtx>("query.principalId", [
  ...forInboxLoopsPeople([
    { method: "POST", path: "/v1/loops/:id/triage/preview", auth: "source", handle: previewLoopTriage },
    { method: "POST", path: "/v1/loops", auth: "either", handle: createLoop },
    { method: "GET", path: "/v1/loops", auth: "either", handle: listLoops },
    { method: "GET", path: "/v1/loops/:id", auth: "either", handle: getLoop },
    { method: "PATCH", path: "/v1/loops/:id", auth: "either", handle: patchLoop },
    { method: "DELETE", path: "/v1/loops/:id", auth: "either", handle: deleteLoop },
    { method: "POST", path: "/v1/loops/:id/fire", auth: "either", handle: fireLoopNow },
    {
      method: "POST",
      path: "/v1/loops/:id/outputs/:outputId/decide",
      auth: "either",
      handle: underLoopLifecycleLock(decideOutput),
    },
    { method: "POST", path: "/v1/loops/:id/grants", auth: "either", handle: graduateShipAction },
    { method: "POST", path: "/v1/loops/:id/autopilot", auth: "either", handle: setAutopilot },
  ]),
  { method: "DELETE", path: "/v1/loops/:id/grants/:grantId", auth: "either", handle: revokeShipGrant },
]);

export const loopRoutes: ReadonlyArray<Route<ApiCtx>> = withInternalAudience(routes);
