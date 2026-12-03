import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Destination } from "../types.ts";
import type { Cron, CronFireLogEntry, CronFireNote, CronSchedule, CronScript } from "../triggers/types.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import {
  FIRE_RETENTION_KEEP_PER_CRON,
  type BeginFireResult,
  type CronFireRecord,
  type CronFireStore,
} from "./fire-store.ts";
import {
  assertNoEscalation,
  buildTriggerBase,
  contentPart,
  type CreateTriggerInput,
  normalizeTitle,
  ownedBy,
} from "../triggers/trigger-store.ts";
import { assertCronRuntime } from "./runtime.ts";
import { hashId } from "../util/crypto.ts";
import {
  advanceNextFireAt,
  isCalendarSchedule,
  normalizeSchedule,
  recoverNextFireAt,
  restartedSchedule,
} from "./schedule.ts";
import { reportFailure } from "../util/errors.ts";
import { claimThenBind, type ClaimedRow } from "../tenants/claim.ts";
import { rosterIds, samePerson } from "../directory/person.ts";
import { assertCronReview, cronRevision, CronReviewError, pausesCronOnly, type CronReviewActor } from "./review.ts";

export interface CreateCronInput extends CreateTriggerInput {
  runtime?: Cron["runtime"];
  enabled?: boolean;
  schedule: Cron["schedule"];
  title?: string;
  action?: string;
  message?: string;
  loopId?: string;
  sessionRef?: string;
  script?: CronScript;
  sharedFrom?: string;
  sharedOrigin?: Cron["sharedOrigin"];
}

export interface CronPatch {
  runtime?: Cron["runtime"];
  title?: string;
  action?: string | null;
  message?: string | null;
  schedule?: CronSchedule;
  enabled?: boolean;
  archived?: boolean;
  destination?: Destination;
  owner?: string;
  sessionRef?: string | null;
  script?: CronScript | null;
  sharedFrom?: null;
  reviewedRevision?: string;
}

interface EditContext {
  before?: Cron;
  actor?: CronReviewActor;
}

export const DEFAULT_FIRE_RUNNING_STALE_MS = 24 * 60 * 60 * 1000;

export const STRANDED_FIRE_NOTE = "fire never completed — stranded by a restart or crash";

export const FIRE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export interface CronStore {
  create(input: CreateCronInput): Promise<Cron>;
  createSharedCopy(input: CreateCronInput, beforeSource?: Cron): Promise<{ cron: Cron; created: boolean }>;
  get(id: string): Promise<Cron | null>;
  list(ids?: readonly string[]): Promise<Cron[]>;
  claimTenants(): Promise<ClaimedRow[]>;
  ownedBy(scopeId: string): Promise<Cron[]>;
  copiesOf(id: string): Promise<Cron[]>;
  copyFor(id: string, recipient: string): Promise<Cron | null>;
  update(id: string, patch: CronPatch, context?: EditContext): Promise<Cron | null>;
  updateLinked(id: string, patch: CronPatch, context?: EditContext): Promise<Cron[]>;
  delete(id: string): Promise<void>;
  setEnabled(id: string, enabled: boolean, context?: EditContext & { reviewedRevision?: string }): Promise<void>;
  setDestination(id: string, destination: Destination | undefined, context?: EditContext): Promise<void>;
  beginFire(id: string, entry: CronFireLogEntry, opts?: { exclusive?: boolean }): Promise<BeginFireResult>;
  sweepStrandedFires(now: number): Promise<number>;
  runningFires(now: number): Promise<CronFireRecord[]>;
  pruneFires(now: number): Promise<number>;
  recordFire(id: string, entry: CronFireLogEntry): Promise<void>;
  listFires(id: string, opts?: { limit?: number }): Promise<{ runs: CronFireLogEntry[]; total: number }>;
  firesByThreadRefs(threadRefs: readonly string[]): Promise<CronFireRecord[]>;
  latestFireForThread(id: string, threadRef: string): Promise<CronFireLogEntry | undefined>;
  setFireNote(id: string, note: CronFireNote): Promise<"applied" | "superseded" | "missing">;
  markFired(fired: Pick<Cron, "id" | "schedule">, at: number, scheduledAt?: number): Promise<void>;
  retireOneShot(fired: Pick<Cron, "id" | "schedule">): Promise<void>;
  markAttempted(id: string, at: number): Promise<void>;
  defer(id: string, until: number): Promise<void>;
  claimSlot(id: string, scheduledAt: number, at: number): Promise<boolean>;
  unclaimSlot(
    fired: Pick<Cron, "id" | "schedule">,
    scheduledAt: number,
    at: number,
    priorLastFiredAt: number | undefined,
  ): Promise<void>;
  due(now: number): Promise<Array<Cron & { scheduledAt: number; tenantId: string }>>;
}

export function cronIsActive(cron: Pick<Cron, "enabled" | "archived" | "schedule" | "lastFiredAt">): boolean {
  if (!cron.enabled || cron.archived) return false;
  const oneShot = cron.schedule.cron === undefined && cron.schedule.everyMs === undefined;
  return !(oneShot && cron.lastFiredAt !== undefined);
}

export function cronTiedTo(cron: Pick<Cron, "destination" | "sessionRef">, threadRef: string): boolean {
  return cron.destination?.target === threadRef || cron.sessionRef === threadRef;
}

export function isDeferred(cron: Pick<Cron, "deferUntil">, now: number): boolean {
  return cron.deferUntil !== undefined && now < cron.deferUntil;
}

function cronFields(patch: CronPatch): Partial<Cron> {
  const fields: Partial<Cron> = {};
  if (patch.runtime !== undefined) fields.runtime = patch.runtime;
  if (patch.title !== undefined) fields.title = normalizeTitle(patch.title);
  if (patch.action !== undefined) fields.action = patch.action ?? undefined;
  if (patch.message !== undefined) fields.message = patch.message ?? undefined;
  if (patch.schedule !== undefined) {
    const normalized = normalizeSchedule(patch.schedule, Date.now());
    fields.schedule = normalized.schedule;
    fields.nextFireAt = normalized.nextFireAt;
  }
  if (patch.enabled !== undefined) fields.enabled = patch.enabled;
  if (patch.archived !== undefined) fields.archived = patch.archived;
  if ("destination" in patch) fields.destination = patch.destination;
  if (patch.archived === true) fields.enabled = false;
  if (patch.owner !== undefined) fields.owner = patch.owner;
  if (patch.sessionRef !== undefined) fields.sessionRef = patch.sessionRef ?? undefined;
  if (patch.script !== undefined) fields.script = patch.script ?? undefined;
  if (patch.sharedFrom === null) fields.sharedFrom = undefined;
  return fields;
}

export function createCronStore(
  backing: DurableMap<Cron>,
  opts: { staleRunningMs?: number; fires: CronFireStore },
): CronStore {
  const staleRunningMs = opts.staleRunningMs ?? DEFAULT_FIRE_RUNNING_STALE_MS;
  const fires = opts.fires;
  const updateLinked: CronStore["updateLinked"] = (id, patch, context) =>
    backing.withLockedRow(id, async (current, tx) => {
      if (!current) return [];
      if (context?.before && !pausesCronOnly(patch) && cronRevision(context.before) !== cronRevision(current))
        throw new CronReviewError("review_changed");
      assertCronReview(current, patch, context?.actor);
      const fields = cronFields(patch);
      if (fields.schedule && isDeepStrictEqual(current.schedule, fields.schedule)) delete fields.nextFireAt;
      const next = { ...current, ...fields };
      assertCronRuntime(next);
      if (isDeepStrictEqual(current, next)) return [current];
      const changed = (["runtime", "title", "action", "message", "schedule", "script"] as const).some(
        (key) => !isDeepStrictEqual(current[key] ?? undefined, next[key] ?? undefined),
      );
      if (changed && next.sharedFrom && next.forkedAt === undefined) next.forkedAt = Date.now();
      const updates: [string, Cron][] = [[id, next]];
      if (changed) {
        for (const copy of await tx.related("sharedFrom")) {
          if (copy.forkedAt !== undefined) continue;
          const updated = {
            ...copy,
            title: next.title,
            action: next.action,
            message: next.message,
            runtime: next.runtime,
            schedule: next.schedule,
            enabled: false,
          };
          if (!isDeepStrictEqual(copy.schedule, next.schedule)) {
            updated.nextFireAt = fields.nextFireAt ?? normalizeSchedule(next.schedule, Date.now()).nextFireAt;
          }
          if (updated.message !== undefined || !updated.action?.trim()) delete updated.runtime;
          assertCronRuntime(updated);
          updates.push([copy.id, updated]);
        }
      }
      return tx.update(updates);
    });
  function prepareCreate(input: CreateCronInput): { id: string; now: number; cron: Cron } {
    assertNoEscalation(input);
    assertCronRuntime(input);
    const now = Date.now();
    const title = normalizeTitle(input.title);
    const { schedule, nextFireAt } = normalizeSchedule(input.schedule, now);
    const id = input.sharedFrom
      ? randomBytes(8).toString("hex")
      : hashId([
          contentPart(input.owner),
          contentPart(input.ownerScopeId),
          contentPart(input.schedule),
          contentPart(input.action),
          contentPart(input.message),
          contentPart(input.destination),
          contentPart(title),
          ...(input.loopId !== undefined ? [contentPart(input.loopId)] : []),
          ...(input.runtime ? [contentPart(input.runtime)] : []),
          ...(input.script ? [contentPart(input.script)] : []),
        ]);
    const cron: Cron = {
      ...buildTriggerBase(input, id, now),
      enabled: input.sharedFrom ? false : input.enabled !== false,
      schedule,
      ...(nextFireAt !== undefined ? { nextFireAt } : {}),
      ...(title ? { title } : {}),
      ...(input.action !== undefined ? { action: input.action } : {}),
      ...(input.message !== undefined ? { message: input.message } : {}),
      ...(input.loopId ? { loopId: input.loopId } : {}),
      ...(input.sessionRef ? { sessionRef: input.sessionRef } : {}),
      ...(input.runtime ? { runtime: input.runtime } : {}),
      ...(input.script ? { script: input.script } : {}),
      ...(input.sharedFrom ? { sharedFrom: input.sharedFrom, sharedOrigin: input.sharedOrigin ?? {} } : {}),
    };
    return { id, now, cron };
  }

  const createSharedCopy: CronStore["createSharedCopy"] = async (input, beforeSource) => {
    if (!input.sharedFrom) throw new Error("sharedFrom is required for a shared cron copy");
    const { id, now, cron } = prepareCreate(input);
    return backing.withLockedRow(input.sharedFrom, async (root, tx) => {
      if (!root) throw new CronReviewError("review_changed");
      const copies = await tx.related("sharedFrom", {
        field: "owner",
        anyOfFold: rosterIds(cron.owner),
        ...(beforeSource && beforeSource.id !== root.id ? { orIds: [beforeSource.id] } : {}),
      });
      const source = beforeSource && beforeSource.id !== root.id ? copies.find((c) => c.id === beforeSource.id) : root;
      if (!source || (beforeSource && cronRevision(beforeSource) !== cronRevision(source)))
        throw new CronReviewError("review_changed");
      const existing = copies.find((c) => samePerson(c.owner, cron.owner));
      if (existing) return { cron: existing, created: false };
      if (root.script || source.script || cron.script)
        throw new Error("a cron with a script can't be shared with a person");
      const inserted = await tx.insert(id, {
        ...cron,
        title: source.title ?? "Shared cron",
        action: source.action,
        message: source.message,
        runtime: source.runtime,
        ...normalizeSchedule(restartedSchedule(source.schedule), now),
      });
      return { cron: inserted, created: true };
    });
  };

  return {
    async create(input) {
      if (input.sharedFrom) return (await createSharedCopy(input)).cron;
      const { id, cron } = prepareCreate(input);
      return backing.putIfAbsent(id, cron);
    },
    createSharedCopy,
    get: (id) => backing.get(id),
    list: async (ids) => {
      if (!ids) return backing.all();
      if (!ids.length) return [];
      const wanted = new Set(ids);
      return (await backing.select({ where: { field: "id", anyOfFold: ids } })).filter((cron) => wanted.has(cron.id));
    },
    claimTenants: () => backing.claimTenants(),
    ownedBy: (scopeId) => ownedBy(backing, scopeId),
    copiesOf: async (id) =>
      (await backing.select({ where: { field: "sharedFrom", anyOfFold: [id] } })).filter((c) => c.sharedFrom === id),
    copyFor: async (id, recipient) => {
      const rows = await backing.select({ where: { field: "sharedFrom", anyOfFold: [id] } });
      return rows.find((c) => c.sharedFrom === id && samePerson(c.owner, recipient)) ?? null;
    },
    update: async (id, patch, context) => (await updateLinked(id, patch, context))[0] ?? null,
    updateLinked,
    delete: (id) => backing.delete(id),
    async setEnabled(id, enabled, context) {
      await updateLinked(
        id,
        { enabled, ...(enabled ? { archived: false } : {}), reviewedRevision: context?.reviewedRevision },
        context,
      );
    },
    async setDestination(id, destination, context) {
      await updateLinked(id, { destination }, context);
    },
    async beginFire(id, entry, opts) {
      if ((await backing.get(id)) === null) return { begun: false };
      if (opts?.exclusive) return fires.beginExclusive(id, entry, staleRunningMs);
      await fires.record(id, entry);
      return { begun: true };
    },
    async sweepStrandedFires(now) {
      return fires.sweepStranded(now, staleRunningMs, STRANDED_FIRE_NOTE);
    },
    runningFires: (now) => fires.listRunning(now - staleRunningMs),
    async pruneFires(now) {
      return fires.pruneEnded({ endedBefore: now - FIRE_RETENTION_MS, keepPerCron: FIRE_RETENTION_KEEP_PER_CRON });
    },
    async recordFire(id, entry) {
      await fires.record(id, entry);
    },
    listFires: (id, opts) => fires.listByCron(id, opts),
    firesByThreadRefs: (threadRefs) => fires.listByThreadRefs(threadRefs),
    latestFireForThread: (id, threadRef) => fires.latestForThread(id, threadRef),
    async setFireNote(id, note) {
      let applied = false;
      const apply = (cron: Cron): Cron => {
        applied = !(cron.lastFireNote && cron.lastFireNote.at > note.at);
        return applied ? { ...cron, lastFireNote: note } : cron;
      };
      if ((await backing.update(id, apply)) === null) return "missing";
      return applied ? "applied" : "superseded";
    },
    async markFired(fired, at, scheduledAt) {
      await backing.update(fired.id, (cron) => {
        if (!isDeepStrictEqual(cron.schedule, fired.schedule)) return cron;
        const advanceFrom = isCalendarSchedule(cron.schedule) ? (scheduledAt ?? at) : at;
        const { deferUntil: _cleared, ...rest } = cron;
        return { ...rest, lastFiredAt: at, nextFireAt: advanceNextFireAt(cron.schedule, advanceFrom) };
      });
    },
    async retireOneShot(fired) {
      await backing.update(fired.id, (cron) =>
        isDeepStrictEqual(cron.schedule, fired.schedule) ? { ...cron, enabled: false } : cron,
      );
    },
    async claimSlot(id, scheduledAt, at) {
      let claimed = false;
      const transform = (cron: Cron): Cron => {
        claimed = false;
        if (cron.archived || !cron.enabled) return cron;
        if (recoverNextFireAt(cron.schedule, cron.createdAt, cron.lastFiredAt, cron.nextFireAt) !== scheduledAt)
          return cron;
        claimed = true;
        const advanceFrom = isCalendarSchedule(cron.schedule) ? scheduledAt : at;
        const next = advanceNextFireAt(cron.schedule, advanceFrom);
        const { nextFireAt: _dropped, deferUntil: _cleared, ...rest } = cron;
        return { ...rest, lastFiredAt: at, ...(next !== undefined ? { nextFireAt: next } : {}) };
      };
      await backing.update(id, transform);
      return claimed;
    },
    async unclaimSlot(fired, scheduledAt, at, priorLastFiredAt) {
      const restore = (cron: Cron): Cron => {
        if (cron.lastFiredAt !== at || !isDeepStrictEqual(cron.schedule, fired.schedule)) return cron;
        const { lastFiredAt: _dropped, ...rest } = cron;
        return {
          ...rest,
          ...(priorLastFiredAt !== undefined ? { lastFiredAt: priorLastFiredAt } : {}),
          nextFireAt: scheduledAt,
        };
      };
      await backing.update(fired.id, restore);
    },
    async markAttempted(id, at) {
      await backing.merge(id, { lastAttemptAt: at });
    },
    async defer(id, until) {
      await backing.merge(id, { deferUntil: until });
    },
    async due(now) {
      const due = await claimThenBind(backing.claimTenants, async (_id, tenant) =>
        (await backing.all()).flatMap((c) => {
          if (c.archived || !c.enabled || isDeferred(c, now)) return [];
          try {
            const scheduledAt = recoverNextFireAt(c.schedule, c.createdAt, c.lastFiredAt, c.nextFireAt);
            if (scheduledAt === undefined || now < scheduledAt) return [];
            return [{ ...c, nextFireAt: scheduledAt, scheduledAt, tenantId: tenant.id }];
          } catch (e) {
            reportFailure(`cron store: due cron ${c.id}`, e);
            return [];
          }
        }),
      );
      return due.flat();
    },
  };
}
