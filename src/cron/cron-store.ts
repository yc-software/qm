import { isDeepStrictEqual } from "node:util";
import { samePerson } from "../directory/person.ts";
import { assertWatch, submissionHead, validateEdit, type WatchWrite } from "./watch.ts";
import { effectiveFire, isPullKey } from "../auto-pilot/pull-watch.ts";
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
  createDeduped,
  type CreateTriggerInput,
  normalizeTitle,
  ownedBy,
} from "../triggers/trigger-store.ts";
import { assertCronRuntime } from "./runtime.ts";
import { hashId } from "../util/crypto.ts";
import {
  advanceNextFireAt,
  isCalendarSchedule,
  isOneShotSchedule,
  normalizeSchedule,
  recoverNextFireAt,
} from "./schedule.ts";
import { claimThenBind, type ClaimedRow } from "../tenants/claim.ts";
import { currentTenant, type Tenant } from "../tenants/context.ts";

const conflicts = {
  ownership: "ownership or destination changed",
  submission: "has different submission limits",
  head: "has a different or unverified read-only head",
  inactive: "is stopped, expired or has no next run",
};

export class WatchConflict extends Error {
  readonly reason: string;
  constructor(id: string, reason: keyof typeof conflicts) {
    super(`watch ${id} ${conflicts[reason]}`);
    this.reason = reason;
  }
}

export interface CreateCronInput extends CreateTriggerInput {
  webhookOrigin?: true;
  connectorSource?: Cron["connectorSource"];
  watchCreatedAt?: number;
  watchedHeadSha?: string;
  watchKey?: string;
  watchSubmitSha?: string;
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
  fullAutonomy?: true;
}

export interface CronPatch {
  webhookOrigin?: true;
  expectedAuthority?: Pick<Cron, "owner" | "ownerScopeId">;
  titleEditor?: string;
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
  forkedAt?: number;
  sharedFrom?: null;
  fullAutonomy?: true | null;
}

const DEFAULT_FIRE_RUNNING_STALE_MS = 24 * 60 * 60 * 1000;

export const STRANDED_FIRE_NOTE = "fire never completed — stranded by a restart or crash";

export const FIRE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export interface CronStore {
  create(input: CreateCronInput): Promise<Cron>;
  get(id: string): Promise<Cron | null>;
  list(ids?: readonly string[]): Promise<Cron[]>;
  claimTenants(): Promise<ClaimedRow[]>;
  ownedBy(scopeId: string): Promise<Cron[]>;
  pendingWatches(
    tenant: Tenant,
    ownerScopeId: Cron["ownerScopeId"],
    owner: string,
    sessionRefs: readonly string[],
    since: number,
  ): Promise<Pick<Cron, "id" | "watchKey" | "schedule" | "nextFireAt" | "deferUntil" | "createdAt" | "botActor">[]>;
  copiesOf(id: string): Promise<Cron[]>;
  update(id: string, patch: CronPatch): Promise<Cron | null>;
  updateLinked(id: string, patch: CronPatch, linked: CronPatch): Promise<Cron[]>;
  delete(id: string): Promise<void>;
  setEnabled(id: string, enabled: boolean, webhookOrigin?: true): Promise<void>;
  setDestination(id: string, destination: Destination | undefined): Promise<void>;
  beginFire(
    id: string,
    entry: CronFireLogEntry,
    opts?: { exclusive?: boolean; unlessFiredSince?: number },
  ): Promise<BeginFireResult>;
  sweepStrandedFires(now: number): Promise<number>;
  runningFires(now: number): Promise<CronFireRecord[]>;
  pruneFires(now: number): Promise<number>;
  recordFire(id: string, entry: CronFireLogEntry): Promise<void>;
  listFires(id: string, opts?: { limit?: number }): Promise<{ runs: CronFireLogEntry[]; total: number }>;
  firesByThreadRefs(threadRefs: readonly string[]): Promise<CronFireRecord[]>;
  latestFireForThread(id: string, threadRef: string): Promise<CronFireLogEntry | undefined>;
  setFireNote(
    id: string,
    note: CronFireNote,
    options: { editor: string; webhookOrigin?: true },
  ): Promise<"applied" | "superseded" | "missing">;
  markFired(fired: Pick<Cron, "id" | "schedule">, at: number, scheduledAt?: number): Promise<void>;
  retireCompleted(fired: Pick<Cron, "id" | "schedule">): Promise<void>;
  markAttempted(id: string, at: number): Promise<void>;
  defer(id: string, until: number): Promise<void>;
  admitWatchWrite(watch: Cron, mode: WatchWrite): Promise<boolean>;
  claimSlot(id: string, scheduledAt: number, at: number): Promise<boolean>;
  unclaimSlot(
    fired: Pick<Cron, "id" | "schedule">,
    scheduledAt: number,
    at: number,
    priorLastFiredAt: number | undefined,
  ): Promise<void>;
  due(now: number): Promise<Array<Cron & { scheduledAt: number; tenantId: string }>>;
}

export function cronEnabled<T extends Pick<Cron, "enabled" | "archived">>(cron: T | null): cron is T {
  return cron !== null && cron.enabled && !cron.archived;
}

export function cronIsActive(cron: Pick<Cron, "enabled" | "archived" | "schedule" | "lastFiredAt">): boolean {
  return cronEnabled(cron) && !(isOneShotSchedule(cron.schedule) && cron.lastFiredAt !== undefined);
}

export function hasPendingFire(cron: Cron): boolean {
  return cronIsActive(cron) && cron.nextFireAt !== undefined;
}

function reusableWatch(cron: Cron) {
  return hasPendingFire(cron) && (!cron.watchKey || !isPullKey(cron.watchKey) || effectiveFire(cron) !== undefined);
}

export function cronTiedTo(cron: Pick<Cron, "destination" | "sessionRef">, threadRef: string): boolean {
  return cron.destination?.target === threadRef || cron.sessionRef === threadRef;
}

export function isDeferred(cron: Pick<Cron, "deferUntil">, now: number): boolean {
  return cron.deferUntil !== undefined && now < cron.deferUntil;
}

function advanced(cron: Cron, scheduledAt: number, at: number): Cron {
  const next = advanceNextFireAt(cron.schedule, isCalendarSchedule(cron.schedule) ? scheduledAt : at);
  const { nextFireAt: _dropped, deferUntil: _cleared, ...rest } = cron;
  return { ...rest, lastFiredAt: at, ...(next !== undefined ? { nextFireAt: next } : {}) };
}

function ownerTitleHash(owner: string, title: string): string {
  return hashId([contentPart([owner, title])], 64);
}

export function ownerCronContext(cron: Cron): boolean {
  const writer = cron.lastFireNote?.by;
  return (
    (!cron.title || cron.ownerTitleHash === ownerTitleHash(cron.owner, cron.title)) &&
    (writer === undefined || samePerson(writer, cron.owner))
  );
}

function applyCronEdit(before: Cron, fields: Partial<Cron>, { expectedAuthority: expected, titleEditor }: CronPatch) {
  if (expected && (before.owner !== expected.owner || before.ownerScopeId !== expected.ownerScopeId))
    throw new Error("cron ownership changed during the edit");
  const next = validateEdit(before, fields);
  if (!samePerson(before.owner, next.owner)) {
    delete next.ownerTitleHash;
    if (next.lastFireNote && next.lastFireNote.by === undefined)
      next.lastFireNote = { ...next.lastFireNote, by: before.owner };
  }
  if ("title" in fields) {
    if (next.title && samePerson(titleEditor, next.owner)) next.ownerTitleHash = ownerTitleHash(next.owner, next.title);
    else delete next.ownerTitleHash;
  }
  if (!ownerCronContext(next)) delete next.fullAutonomy;
  return next;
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
  if (patch.destination !== undefined) fields.destination = patch.destination;
  if (patch.archived === true) fields.enabled = false;
  if (patch.owner !== undefined) fields.owner = patch.owner;
  if (patch.sessionRef !== undefined) fields.sessionRef = patch.sessionRef ?? undefined;
  if (patch.script !== undefined) fields.script = patch.script ?? undefined;
  if (patch.forkedAt !== undefined) fields.forkedAt = patch.forkedAt;
  if (patch.sharedFrom === null) fields.sharedFrom = undefined;
  if (patch.fullAutonomy !== undefined) fields.fullAutonomy = patch.fullAutonomy ?? undefined;
  const onlyDisables =
    fields.enabled === false && Object.keys(fields).every((key) => key === "enabled" || key === "archived");
  if (patch.webhookOrigin && !onlyDisables) fields.webhookOrigin = true;
  return fields;
}

export function createCronStore(
  backing: DurableMap<Cron>,
  opts: { staleRunningMs?: number; fires: CronFireStore },
): CronStore {
  const staleRunningMs = opts.staleRunningMs ?? DEFAULT_FIRE_RUNNING_STALE_MS;
  const fires = opts.fires;
  const copiesOf = async (id: string) =>
    (await backing.select({ where: { field: "sharedFrom", anyOfFold: [id] } })).filter((c) => c.sharedFrom === id);
  return {
    async create(input) {
      assertNoEscalation(input);
      assertCronRuntime(input);
      const now = Date.now();
      const title = normalizeTitle(input.title);
      const { schedule, nextFireAt } = normalizeSchedule(input.schedule, now);
      assertWatch(input);
      if (input.watchKey !== undefined && input.enabled === false) throw new Error("a watch must start enabled");
      const key = input.watchKey?.toLowerCase();
      const contentId =
        key !== undefined
          ? hashId(["watch", contentPart([input.owner, input.ownerScopeId, input.sessionRef, key])])
          : hashId([
              contentPart(input.owner),
              contentPart(input.ownerScopeId),
              contentPart(input.schedule),
              contentPart(input.action),
              contentPart(input.message),
              contentPart(input.destination),
              ...(input.connectorSource ? [contentPart(input.connectorSource)] : []),
              contentPart(title),
              ...(input.loopId !== undefined ? [contentPart(input.loopId)] : []),
              ...(input.runtime ? [contentPart(input.runtime)] : []),
              ...(input.script ? [contentPart(input.script)] : []),
              ...(input.sharedFrom ? [contentPart(input.sharedFrom)] : []),
              ...(input.webhookOrigin ? ["webhook"] : []),
            ]);
      const cron = await createDeduped<Cron>(backing, contentId, (id) => ({
        ...buildTriggerBase(input, id, input.watchCreatedAt ?? now),
        ...(input.webhookOrigin ? { webhookOrigin: true } : {}),
        ...(input.connectorSource ? { connectorSource: input.connectorSource } : {}),
        ...(key !== undefined ? { watchKey: key } : {}),
        ...(input.watchSubmitSha !== undefined ? { watchSubmitSha: input.watchSubmitSha } : {}),
        ...(input.watchedHeadSha !== undefined ? { watchedHeadSha: input.watchedHeadSha } : {}),
        enabled: input.sharedFrom ? false : input.enabled !== false,
        schedule,
        ...(nextFireAt !== undefined ? { nextFireAt } : {}),
        ...(title ? { title } : {}),
        ...(title && !input.sharedFrom ? { ownerTitleHash: ownerTitleHash(input.owner, title) } : {}),
        ...(input.action !== undefined ? { action: input.action } : {}),
        ...(input.message !== undefined ? { message: input.message } : {}),
        ...(input.loopId ? { loopId: input.loopId } : {}),
        ...(input.sessionRef ? { sessionRef: input.sessionRef } : {}),
        ...(input.runtime ? { runtime: input.runtime } : {}),
        ...(input.script ? { script: input.script } : {}),
        ...(input.sharedFrom ? { sharedFrom: input.sharedFrom } : {}),
        ...(input.fullAutonomy ? { fullAutonomy: true as const } : {}),
      }));
      if (key !== undefined) {
        if (
          cron.watchKey !== key ||
          cron.owner !== input.owner ||
          cron.ownerScopeId !== input.ownerScopeId ||
          cron.sessionRef !== input.sessionRef ||
          !!cron.botActor !== !!input.botActor ||
          !!cron.webhookOrigin !== !!input.webhookOrigin ||
          contentPart(cron.destination) !== contentPart(input.destination)
        )
          throw new WatchConflict(contentId, "ownership");
        assertWatch(cron);
        if (cron.watchSubmitSha !== input.watchSubmitSha) throw new WatchConflict(contentId, "submission");
        if (input.watchedHeadSha !== undefined && cron.watchedHeadSha !== input.watchedHeadSha)
          throw new WatchConflict(contentId, "head");
        if (!reusableWatch(cron)) throw new WatchConflict(contentId, "inactive");
      }
      return cron;
    },
    get: (id) => backing.get(id),
    list: async (ids) => {
      if (!ids) return backing.all();
      if (!ids.length) return [];
      const wanted = new Set(ids);
      return (await backing.select({ where: { field: "id", anyOfFold: ids } })).filter((cron) => wanted.has(cron.id));
    },
    claimTenants: () => backing.claimTenants(),
    ownedBy: (scopeId) => ownedBy(backing, scopeId),
    pendingWatches: (tenant, ownerScopeId, owner, sessionRefs, since) =>
      backing.transaction(tenant, async (client) => {
        const { rows } = await client.query<{ watch: Cron }>(
          `SELECT json - ARRAY['action','script','message','destination','lastFireNote','title','ownerTitleHash','runtime','watchSubmitSha','watchedHeadSha','directMergeClaimed'] AS watch
         FROM crons
         WHERE tenant_id = $1 AND lower(json->>'ownerScopeId') = lower($2) AND json->>'ownerScopeId' = $2
           AND json->>'owner' = $3 AND json->>'sessionRef' = ANY($4::text[]) AND json ? 'watchKey'
           AND json->'createdAt' >= to_jsonb($5::bigint)`,
          [tenant.id, ownerScopeId, owner, sessionRefs, since],
        );
        return rows.map((row) => row.watch).filter(reusableWatch);
      }),
    copiesOf,
    async update(id, patch) {
      const own = cronFields(patch);
      return backing.update(id, (before) => applyCronEdit(before, own, patch));
    },
    async updateLinked(id, patch, linked) {
      const before = await backing.get(id);
      if (!before) return [];
      const own = cronFields(patch);
      const shared = cronFields(linked);
      const hasShared = Object.keys(shared).length > 0;
      const copies = hasShared ? (await copiesOf(id)).filter((c) => !c.forkedAt).map((c) => c.id) : [];
      let sourceNext: Cron | null = null;
      const updated = await backing.mutateMany([
        {
          id,
          apply: (c) => {
            if (!c) return null;
            const next = applyCronEdit(c, own, patch);
            sourceNext = next;
            return next;
          },
        },
        ...copies.map((copy) => ({
          id: copy,
          apply: (c: Cron | null) => {
            if (!sourceNext || !c || c.forkedAt || c.sharedFrom !== id) return null;
            const next: Cron = { ...c, ...shared, schedule: sourceNext.schedule, enabled: false };
            if (shared.schedule !== undefined) {
              if (shared.nextFireAt !== undefined) next.nextFireAt = shared.nextFireAt;
              else delete next.nextFireAt;
            } else if (!isDeepStrictEqual(c.schedule, sourceNext.schedule)) {
              const { nextFireAt } = normalizeSchedule(sourceNext.schedule, Date.now());
              if (nextFireAt !== undefined) next.nextFireAt = nextFireAt;
              else delete next.nextFireAt;
            }
            for (const key of ["title", "action", "message", "runtime"] as const) {
              if (sourceNext[key] === undefined) delete next[key];
              else Object.assign(next, { [key]: sourceNext[key] });
            }
            if (next.message !== undefined || !next.action?.trim()) delete next.runtime;
            if (sourceNext.webhookOrigin) next.webhookOrigin = true;
            delete next.ownerTitleHash;
            delete next.fullAutonomy;
            assertCronRuntime(next);
            return next;
          },
        })),
      ]);
      return sourceNext ? updated : [];
    },
    delete: (id) => backing.delete(id),
    async setEnabled(id, enabled, webhookOrigin) {
      await backing.merge(
        id,
        cronFields({ enabled, ...(enabled ? { archived: false } : {}), ...(webhookOrigin ? { webhookOrigin } : {}) }),
      );
    },
    async setDestination(id, destination) {
      await backing.update(id, (before) => validateEdit(before, { destination }));
    },
    async beginFire(id, entry, opts) {
      if ((await backing.get(id)) === null) return { begun: false };
      if (opts?.exclusive) return fires.beginExclusive(id, entry, staleRunningMs, opts.unlessFiredSince);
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
    async setFireNote(id, note, { editor, webhookOrigin }) {
      let applied = false;
      const apply = (cron: Cron): Cron => {
        applied = !(cron.lastFireNote && cron.lastFireNote.at > note.at);
        if (!applied) return cron;
        const lastFireNote = samePerson(editor, cron.owner) ? note : { ...note, by: editor };
        const next = { ...cron, lastFireNote };
        if (!ownerCronContext(next)) delete next.fullAutonomy;
        if (webhookOrigin) next.webhookOrigin = true;
        return next;
      };
      if ((await backing.update(id, apply)) === null) return "missing";
      return applied ? "applied" : "superseded";
    },
    async markFired(fired, at, scheduledAt) {
      await backing.update(fired.id, (cron) => {
        if (!isDeepStrictEqual(cron.schedule, fired.schedule)) return cron;
        const next = advanced(cron, scheduledAt ?? at, at);
        return cron.watchKey && next.nextFireAt === undefined ? { ...next, enabled: false } : next;
      });
    },
    async retireCompleted(fired) {
      await backing.update(fired.id, (cron) =>
        isDeepStrictEqual(cron.schedule, fired.schedule) ? { ...cron, enabled: false } : cron,
      );
    },
    async admitWatchWrite(watch, mode) {
      let admitted = false;
      await backing.update(watch.id, (cron) => {
        const now = Date.now();
        admitted =
          !!cron.watchKey &&
          !!submissionHead(cron) &&
          hasPendingFire(cron) &&
          (cron.schedule.until === undefined || now <= cron.schedule.until) &&
          (mode !== "queue" || advanceNextFireAt(cron.schedule, now) !== undefined) &&
          isDeepStrictEqual(cron, watch);
        return admitted && mode === "direct" ? { ...cron, directMergeClaimed: true } : cron;
      });
      return admitted;
    },
    async claimSlot(id, scheduledAt, at) {
      let claimed = false;
      const transform = (cron: Cron): Cron => {
        claimed = false;
        if (cron.archived || !cron.enabled) return cron;
        if (recoverNextFireAt(cron.schedule, cron.createdAt, cron.lastFiredAt, cron.nextFireAt) !== scheduledAt)
          return cron;
        claimed = true;
        return advanced(cron, scheduledAt, at);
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
      const due = await claimThenBind(backing.claimTenants, async () =>
        (await backing.all()).flatMap((c) => {
          if (c.archived || !c.enabled || isDeferred(c, now)) return [];
          const scheduledAt = recoverNextFireAt(c.schedule, c.createdAt, c.lastFiredAt, c.nextFireAt);
          if (scheduledAt === undefined || now < scheduledAt) return [];
          return [{ ...c, nextFireAt: scheduledAt, scheduledAt, tenantId: currentTenant() }];
        }),
      );
      return due.flat();
    },
  };
}
