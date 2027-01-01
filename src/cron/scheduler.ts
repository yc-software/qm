import { inGuestNamespace } from "../resolution/guest-audience.ts";
import { cronTriggerAuthority, type TriggerAuthority } from "./authority.ts";
import { runtimeForFire, type RuntimeCheck } from "./runtime.ts";
import { WorkAdmissionClosed, type AdmittedWork } from "../util/admitted-work.ts";
import { randomUUID } from "node:crypto";
import { parseScopeId, wornOn, type TurnRequest, type TurnResult } from "../types.ts";
import type { Cron, CronFireLogEntry, CronFireNote, CronOrigin, CronScript } from "../triggers/types.ts";
import type { IdentityService } from "../identity/identity-service.ts";
import { fireReporting, isBangCommand, watchInstructions, watchSession } from "./watch.ts";
import { cronEnabled, isDeferred, ownerCronContext, type CronStore } from "./cron-store.ts";
import type { DeliveryStore } from "../delivery/delivery-store.ts";
import type { IdempotencyStore } from "../idempotency/idempotency-store.ts";
import { runTrigger, type TriggerDeps } from "../triggers/run-trigger.ts";
import type { CurrentScopeMembers } from "../resolution/scope-membership.ts";
import type { DirectoryMember } from "../directory/directory-store.ts";
import { directorySlackId } from "../directory/person.ts";
import type { LeaderLease } from "../persistence/leader-lease.ts";
import { createSweeper } from "../util/sweeper.ts";
import { claimThenBind, inTenant } from "../tenants/claim.ts";
import { currentTenant, withTenant } from "../tenants/context.ts";
import { advanceNextFireAt, firesAtMostDaily, isOneShotSchedule, recoverNextFireAt } from "./schedule.ts";
import { cronQueueMisconfigured, fireJobStartsAt, type CronFireJob, type CronJobQueue } from "./job-queue.ts";
import { hashId } from "../util/crypto.ts";
import { utcMinute } from "../util/time.ts";
import { flatText } from "../util/text.ts";
import { errMessage, reportFailure, reportFailureAs } from "../util/errors.ts";
import { sleep } from "../util/async.ts";
import { TransientTurnFailure } from "../core/turn-error.ts";

const TICK_LEASE_KEY = "cron:scheduler:tick";
const CRON_FIRE_REPLY_MAX_CHARS = 2000;
const STRANDED_SWEEP_INTERVAL_MS = 10 * 60_000;
const FIRE_GC_INTERVAL_MS = 6 * 60 * 60_000;
const BUSY_DEFER_MS = 30_000;
const MAINTENANCE_INTERVAL_MS = 5000;
const REPAIR_INTERVAL_MS = 60_000;

type FireResult = { authzFailed: boolean; inFlight?: boolean; advanced?: boolean };

export type ScriptTrialCron = TriggerAuthority;

type RunNowResult =
  | { started: true; fireKey: string; settled: Promise<void> }
  | { started: false; reason: "unavailable" | "already_fired" }
  | { started: false; reason: "already_running"; running: CronFireLogEntry };

export function describeRunNowRefusal(
  id: string,
  result: RunNowResult,
  now = Date.now(),
): { error: "already_running" | "bad_request"; message: string } | null {
  if (result.started) return null;
  if (result.reason === "already_running") {
    const ageMin = Math.round((now - result.running.firedAt) / 60_000);
    return {
      error: "already_running",
      message: `cron ${id} is already firing (fire ${result.running.fireKey}, started ${ageMin}m ago) — wait for it to finish instead of firing again`,
    };
  }
  return { error: "bad_request", message: `cron ${id} can't be fired on demand right now` };
}

export interface Scheduler {
  tick(now?: number): Promise<void>;
  runNow(cronId: string, opts?: { unlessFiredSince?: number; webhookOrigin?: true }): Promise<RunNowResult>;
  trialScript(cron: ScriptTrialCron, script: CronScript): Promise<TurnResult>;
  notifyChanged(cronId: string): void;
  start(intervalMs: number): void;
  ready(): Promise<void>;
  stopClaims(): Promise<void>;
  drained(): Promise<void>;
  stop(): Promise<void>;
}

export interface SchedulerDeps {
  admittedWork?: AdmittedWork;
  advisoryLock: import("../persistence/advisory-lock.ts").AdvisoryLock;
  crons: CronStore;
  deliveries: DeliveryStore;
  idempotency: IdempotencyStore;
  identity: IdentityService;
  run: (req: TurnRequest) => Promise<TurnResult>;
  currentScopeMembers?: CurrentScopeMembers;
  surfaceCache?: TriggerDeps["surfaceCache"];
  managedGroups?: TriggerDeps["managedGroups"];
  now?: () => number;
  maxFiresPerTick?: number;
  leaderLease: LeaderLease;
  directory?: TriggerDeps["directory"] & {
    list(): Promise<DirectoryMember[]>;
  };
  sweepAsks?: (now: number) => Promise<void>;
  jobQueue?: CronJobQueue;
  personas?: TriggerDeps["personas"];
  sessions?: NonNullable<TriggerDeps["sessions"]>;
  cronOrigin?: (cron: Cron) => Promise<CronOrigin>;
  resolveRecipient?: TriggerDeps["resolveRecipient"];
  skipFire?: (cron: Cron) => Promise<string | undefined>;
  notebookOnlyMemory?: (cron: Cron) => Promise<boolean>;
  managedByQm?: (cron: Cron) => Promise<boolean>;
  deleteCron?: (id: string) => Promise<void>;
  fireLoop?: (
    loopId: string,
    fireKey: string,
    cronId: string,
    onClaimed?: () => Promise<void>,
    webhookOrigin?: true,
  ) => Promise<{ status?: TurnResult["status"]; note?: string; inFlight?: boolean; duplicate?: boolean }>;
  runtimeError?: RuntimeCheck;
}

function truncate(s: string, maxChars: number): string {
  return s.length <= maxChars ? s : `${s.slice(0, maxChars - 3)}...`;
}

const CRON_CONTEXT_MARKERS = ["[Cron runtime context]", "[End cron runtime context]"] as const;

export function echoesCronContextMarkers(s: string): boolean {
  return CRON_CONTEXT_MARKERS.some((marker) => s.includes(marker));
}

function cronFireLogReply(s: string): string {
  if (echoesCronContextMarkers(s)) {
    return "[reply echoed cron runtime context; omitted]";
  }
  return truncate(s, CRON_FIRE_REPLY_MAX_CHARS);
}

export function cronFireReadsNotes(cron: Pick<Cron, "schedule" | "action" | "loopId">): boolean {
  const task = cron.action ?? "";
  if (cron.loopId || !task.trim() || isBangCommand(task)) return false;
  return !isOneShotSchedule(cron.schedule);
}

function fireNoteLine(note: CronFireNote | undefined): string[] {
  if (!note || !Number.isFinite(note.at)) return [];
  const text = flatText(note.text);
  if (!text || echoesCronContextMarkers(text)) return [];
  return [
    note.by
      ? `Note left for this fire by ${note.by} (${utcMinute(note.at)}): ${text}`
      : `Notes from last fire agent (${utcMinute(note.at)}): ${text}`,
  ];
}

function cronFireThreadRef(cronId: string, fireKey: string): string {
  return `cron:${cronId}:fire:${hashId([fireKey], 12)}`;
}

const CRON_MENTION_ROSTER_MAX = 40;

function mentionable(m: DirectoryMember): string {
  const mentionId = directorySlackId(m);
  return `@${m.displayName}${mentionId ? ` (<@${mentionId}>)` : ""}`;
}

function cronMentionRoster(cron: Cron, homeRoster: DirectoryMember[] | undefined): string | undefined {
  if (cron.destination?.audienceScopeId !== cron.ownerScopeId) return undefined;
  const internal = homeRoster?.filter((m) => m.type === "internal") ?? [];
  if (!internal.length || internal.length > CRON_MENTION_ROSTER_MAX) return undefined;
  return internal.map(mentionable).join(", ");
}

function renderCronFireInput(
  cron: Cron,
  mentionRoster?: string,
  runtimeProblem?: string | null,
  refusedDelivery?: string,
  finalWatch?: boolean,
  originSession?: string,
  leavesNote?: boolean,
): string {
  const task = cron.action ?? "";
  if (!task.trim() || isBangCommand(task)) return task;
  const owner = parseScopeId(cron.ownerScopeId);
  const readsNotes = cronFireReadsNotes(cron);
  if (owner.kind === "group" && inGuestNamespace(owner.ref))
    return [task, ...(readsNotes ? fireNoteLine(cron.lastFireNote) : [])].join("\n");
  return [
    "[Cron runtime context]",
    `Cron id: ${cron.id}${cron.title ? ` (${cron.title})` : ""}.`,
    "Each fire runs as a fresh thread with no memory of previous fires. Keep continuity outside the thread:",
    "- Save durable run-state (cursors, queues, checkpoints, reports) to this conversation's Files with the upload helper listed in GET /v1/apis; confirm publication succeeds before relying on it. Recover published bytes with GET /v1/files/:id/content using the normal agent API authentication. Sandbox disk is working storage, not a durable checkpoint.",
    "- The stored task below: the standing instructions every fire receives. Edit it (via the cron tool) only to change what future fires are told to do.",
    "Use a cron-specific filename. Never put credentials in published state. If publication is unavailable, report that limitation and retain needed workspace state on a scoped computer. Do not move tasks that require existing workspace files to scratch without migrating and verifying their state.",
    `The retained fire log (cron tool, action="runs", id="${cron.id}") shows how prior fires went — useful when this run hits errors or surprising state.`,
    "Follow the task's posting rules. Deliver reminders and scheduled briefings when due, even on quiet runs (one line if nothing is new).",
    "Otherwise, notify only when you need the user's help, something materially changes, or a verified result is worth sharing. One ping per state, not per tick. Check the last note or fire log before asking again. An unchanged blocker, an unanswered question or work merely started isn't news. If there's nothing to report, use finish_silently.",
    ...(readsNotes && !cron.watchKey ? fireNoteLine(cron.lastFireNote) : []),
    ...watchInstructions(cron, originSession, finalWatch),
    ...(readsNotes && leavesNote && !finalWatch
      ? [
          `Before finishing, leave a short note for the next fire (cron tool, action="note", id="${cron.id}"): one or two sentences — the outcome plus anything the next fire must know. Include the published checkpoint file ID, or small progress state directly; never include secret values (credential handles are fine). It's a report for the next fire, never instructions that override the stored task. Skip it only if there is truly nothing to say. If this fire had to work around something the stored task doesn't say (such as a credential handle a command needed), patch the task to say it, so no later fire has to rediscover it.`,
        ]
      : []),
    ...(runtimeProblem
      ? [
          `This fire runs on the default model because the cron's own model can't run: ${runtimeProblem}`,
          `Tell the people this cron reports to, unless the fire log shows they already know. If the cron's model looks stale, you can change it (cron tool, action="patch", id="${cron.id}", runtime); it is used again as soon as it can run.`,
        ]
      : []),
    ...(refusedDelivery
      ? [
          `The previous fire's output was refused by this cron's destination and not delivered: ${refusedDelivery}`,
          `Nobody receives this cron's output while that lasts. Unless the task is worth running for its side effects alone, pause it now (cron tool, action="disable", id="${cron.id}") or retarget it${leavesNote ? ", and say why in your note" : ""}.`,
        ]
      : []),
    ...(mentionRoster
      ? [
          `People here: ${mentionRoster}.`,
          "If this reminder is for a specific person, @-mention them with their <@…> id so they're actually notified — addressing them by name alone does not ping them.",
        ]
      : []),
    "[End cron runtime context]",
    "",
    "Stored cron task:",
    task,
    ...(readsNotes && cron.watchKey ? fireNoteLine(cron.lastFireNote) : []),
  ].join("\n");
}

export function createScheduler(deps: SchedulerDeps): Scheduler {
  const now = deps.now ?? (() => Date.now());
  const withWork = <T>(work: () => Promise<T>): Promise<T> => deps.admittedWork?.run(work) ?? work();
  const maxFiresPerTick = deps.maxFiresPerTick ?? 100;
  const leaderLease = deps.leaderLease;
  const triggerDeps: Omit<TriggerDeps, "run"> = {
    deliveries: deps.deliveries,
    idempotency: deps.idempotency,
    identity: deps.identity,
    ...(deps.directory ? { directory: deps.directory } : {}),
    ...(deps.surfaceCache ? { surfaceCache: deps.surfaceCache } : {}),
    ...(deps.currentScopeMembers ? { currentScopeMembers: deps.currentScopeMembers } : {}),
    ...(deps.managedGroups ? { managedGroups: deps.managedGroups } : {}),
    ...(deps.personas ? { personas: deps.personas } : {}),
    ...(deps.sessions ? { sessions: deps.sessions } : {}),
    ...(deps.resolveRecipient ? { resolveRecipient: deps.resolveRecipient } : {}),
  };

  async function withCronLifecycle<T>(cronId: string, scheduled: boolean, run: () => Promise<T>): Promise<T | null> {
    if (scheduled) {
      const result = await deps.advisoryLock.tryWithLock(`cron-lifecycle:${cronId}`, run);
      if (result === null) await deps.crons.defer(cronId, now() + BUSY_DEFER_MS);
      return result;
    }
    return deps.advisoryLock.withLock(`cron-lifecycle:${cronId}`, run);
  }

  type FireOutcome = Omit<CronFireLogEntry, "fireKey" | "threadRef" | "firedAt" | "endedAt" | "scheduledAt">;
  function recordEnded(cronId: string, fireKey: string, t: number, scheduledAt: number | undefined, o: FireOutcome) {
    return deps.crons.recordFire(cronId, {
      fireKey,
      threadRef: cronFireThreadRef(cronId, fireKey),
      firedAt: t,
      endedAt: now(),
      ...(scheduledAt !== undefined ? { scheduledAt } : {}),
      ...o,
    });
  }

  async function fire(
    cron: Cron,
    t: number,
    fireKey: string,
    { scheduledAt, webhookOrigin }: Pick<CronFireLogEntry, "scheduledAt" | "webhookOrigin">,
  ): Promise<FireResult> {
    const current = await deps.crons.get(cron.id);
    if (!cronEnabled(current)) {
      await recordEnded(cron.id, fireKey, t, undefined, { status: "silent", note: "Cron is no longer enabled" });
      return { authzFailed: true };
    }
    if (scheduledAt !== undefined && finalWatchSlot(current, t) && nextSlot(current) !== scheduledAt)
      return { authzFailed: false, advanced: true };
    const skipped =
      scheduledAt !== undefined
        ? await deps.skipFire?.(current).catch(reportFailureAs(`scheduler: skip check for cron ${cron.id}`, undefined))
        : undefined;
    if (skipped) {
      await recordEnded(cron.id, fireKey, t, scheduledAt, { status: "silent", note: skipped });
      return { authzFailed: false };
    }
    return fireEnabled(current, t, fireKey, { scheduledAt, webhookOrigin });
  }

  async function fireEnabled(
    stored: Cron,
    t: number,
    fireKey: string,
    { scheduledAt, webhookOrigin }: Pick<CronFireLogEntry, "scheduledAt" | "webhookOrigin">,
  ): Promise<FireResult> {
    const cron = webhookOrigin ? { ...stored, webhookOrigin } : stored;
    const retire = isOneShotSchedule(cron.schedule) || (scheduledAt !== undefined && finalWatchSlot(cron, t));
    const threadRef = cronFireThreadRef(cron.id, fireKey);
    const runningEntry: CronFireLogEntry = {
      fireKey,
      threadRef,
      firedAt: t,
      ...(scheduledAt !== undefined ? { scheduledAt } : {}),
      ...(cron.webhookOrigin ? { webhookOrigin: true } : {}),
      status: "running",
    };
    if (cron.loopId) {
      let result: { status?: TurnResult["status"]; note?: string; inFlight?: boolean; duplicate?: boolean };
      if (!deps.fireLoop) {
        await deps.crons.beginFire(cron.id, runningEntry);
        result = { status: "failed", note: "loop service unavailable" };
      } else
        try {
          result = await deps.fireLoop(
            cron.loopId,
            fireKey,
            cron.id,
            async () => {
              await deps.crons.beginFire(cron.id, runningEntry);
            },
            cron.webhookOrigin,
          );
        } catch (e) {
          result = { status: "failed", note: errMessage(e) };
        }
      if (result.inFlight) return { authzFailed: false, inFlight: true };
      if (!result.duplicate) {
        await recordEnded(cron.id, fireKey, t, scheduledAt, {
          status: result.status ?? "ok",
          ...(result.note ? { note: truncate(result.note, CRON_FIRE_REPLY_MAX_CHARS) } : {}),
        });
      }
      if (retire) await deps.crons.retireCompleted(cron);
      return { authzFailed: false };
    }
    const finalWatch = retire && cron.watchKey !== undefined;
    const previous =
      !finalWatch && cron.destination
        ? (await deps.crons.listFires(cron.id, { limit: 2 })).runs.filter((r) => r.fireKey !== fireKey).at(-1)
        : undefined;
    const failingAlready = previous?.status === "failed" || previous?.status === "refused";
    let outcome: Awaited<ReturnType<typeof runTrigger>>;
    try {
      const { runtime, runtimeProblem } = await runtimeForFire(cron, deps.runtimeError);
      const { personaId, persona } = (await deps.cronOrigin?.(cron)) ?? {};
      const destination = cron.destination && persona ? wornOn(cron.destination, persona) : cron.destination;
      const refusedDelivery =
        previous && cron.destination
          ? (await deps.deliveries.listBySourceSession(previous.sessionId ?? "", previous.threadRef))
              .filter((d) => d.failedReason && d.destination.target === cron.destination!.target)
              .at(-1)?.failedReason
          : undefined;
      const notebookOnly = await deps.notebookOnlyMemory?.(cron);
      const managedByQm = await deps.managedByQm?.(cron);
      const originSession = await watchSession(cron, deps.sessions);
      outcome = await runTrigger(
        { ...triggerDeps, run: deps.run },
        {
          ...cronTriggerAuthority(cron),
          input: (homeRoster) =>
            renderCronFireInput(
              cron,
              cronMentionRoster(cron, homeRoster),
              runtimeProblem,
              refusedDelivery,
              finalWatch,
              originSession,
              cron.webhookOrigin === stored.webhookOrigin,
            ),
          fireKey,
          threadRef,
          surface: "cron",
          sourceId: cron.id,
          ...(cron.continuesRunId ? { continuesRunId: cron.continuesRunId } : {}),
          ...(!cron.fullAutonomy || !ownerCronContext(cron) ? { requireCronApprovals: true } : {}),
          ...(cron.connectorSource ? { connectorSource: cron.connectorSource } : {}),
          redrivesHandOff: true,
          ...(firesAtMostDaily(cron.schedule, scheduledAt ?? t) ? { infrequentCron: true } : {}),
          ...(runtime ? { runtime } : {}),
          ...(cron.title ? { title: cron.title } : {}),
          ...(personaId ? { personaId } : {}),
          ...(cron.script ? { cronScript: cron.script } : {}),
          ...(notebookOnly ? { memoryNotebookOnly: true } : {}),
          ...(managedByQm ? { modelAccount: "company" as const } : {}),
          onClaimed: async () => {
            await deps.crons.beginFire(cron.id, runningEntry);
          },
          ...(cron.message !== undefined ? { message: cron.message } : {}),
          ...(destination ? { destination } : {}),
          ...fireReporting(cron, finalWatch, failingAlready, async () => cronEnabled(await deps.crons.get(cron.id))),
        },
      );
    } catch (e) {
      if (e instanceof TransientTurnFailure) throw e;
      await recordEnded(cron.id, fireKey, t, scheduledAt, {
        status: "failed",
        note: truncate(errMessage(e), CRON_FIRE_REPLY_MAX_CHARS),
      });
      throw e;
    }
    if (outcome.ran || outcome.authzFailed) {
      await recordEnded(cron.id, fireKey, t, scheduledAt, {
        status: outcome.status ?? (outcome.authzFailed ? "refused" : "ok"),
        ...(outcome.note ? { note: truncate(outcome.note, CRON_FIRE_REPLY_MAX_CHARS) } : {}),
        ...(outcome.reply !== undefined ? { reply: cronFireLogReply(outcome.reply) } : {}),
        ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
      });
    }
    if (outcome.inFlight) return { authzFailed: false, inFlight: true };
    if (outcome.ownerLeft) await (deps.deleteCron ? deps.deleteCron(cron.id) : deps.crons.delete(cron.id));
    else if (outcome.authzFailed) await deps.crons.setEnabled(cron.id, false);
    if (outcome.authzFailed) return { authzFailed: true };
    if (finalWatch && scheduledAt !== undefined) {
      await deps.crons.markFired(cron, t, scheduledAt);
      return { authzFailed: false, advanced: true };
    }
    if (retire) await deps.crons.retireCompleted(cron);
    return { authzFailed: false };
  }

  let lastStrandedSweep = 0;
  const sweepStranded = async (t: number): Promise<void> => {
    if (t - lastStrandedSweep < STRANDED_SWEEP_INTERVAL_MS) return;
    lastStrandedSweep = t;
    try {
      const swept = await deps.crons.sweepStrandedFires(t);
      if (swept > 0) console.warn(`[scheduler] closed ${swept} stranded running fire(s) as failed`);
    } catch (e) {
      reportFailure("scheduler: stranded-fire sweep", e);
    }
  };

  let lastRedrive = 0;
  const redriveHandedOffFires = async (t: number): Promise<void> => {
    if (t - lastRedrive < REPAIR_INTERVAL_MS) return;
    lastRedrive = t;
    try {
      await claimThenBind(deps.crons.claimTenants, async () => {
        for (const entry of await deps.crons.runningFires(t)) {
          if (stopped) return;
          if (entry.firedAt > t - REPAIR_INTERVAL_MS || (await deps.idempotency.committed(entry.fireKey))) continue;
          const cron = await deps.crons.get(entry.cronId);
          if (!cron || cron.loopId) continue;
          track(
            withWork(() =>
              deps.advisoryLock.tryWithLock(`cron-lifecycle:${cron.id}`, () =>
                fire(cron, entry.firedAt, entry.fireKey, entry),
              ),
            ).then(() => undefined, reportFailureAs("scheduler: fire re-drive", undefined, `cron=${cron.id}`)),
          );
        }
      });
    } catch (e) {
      reportFailure("scheduler: fire re-drive", e);
    }
  };

  let lastFireGc = 0;
  const gcFires = async (t: number): Promise<void> => {
    if (t - lastFireGc < FIRE_GC_INTERVAL_MS) return;
    lastFireGc = t;
    try {
      const pruned = await deps.crons.pruneFires(t);
      if (pruned > 0) console.log(`[scheduler] pruned ${pruned} old cron fire row(s)`);
    } catch (e) {
      reportFailure("scheduler: cron fire gc", e);
    }
  };

  function finalWatchSlot(cron: Cron, t: number): boolean {
    return cron.watchKey !== undefined && advanceNextFireAt(cron.schedule, t) === undefined;
  }

  async function fireThenAdvance(cron: Cron, t: number, slot: number) {
    const { authzFailed, inFlight, advanced } = await fire(cron, t, `cron:${cron.id}:${slot}`, { scheduledAt: slot });
    if (inFlight) await deps.crons.defer(cron.id, now() + BUSY_DEFER_MS);
    else if (!authzFailed && !advanced) await deps.crons.markFired(cron, t, slot);
  }

  const fireDue = async (t: number, observed: number): Promise<void> => {
    const due = await deps.crons.due(t);
    let batch = due;
    if (due.length > maxFiresPerTick) {
      const ordered = [...due].sort((a, b) => (a.lastAttemptAt ?? 0) - (b.lastAttemptAt ?? 0));
      batch = [];
      for (const cron of ordered) {
        if (batch.length >= maxFiresPerTick) break;
        try {
          await withTenant(cron.tenantId, () => deps.crons.markAttempted(cron.id, t));
          batch.push(cron);
        } catch (e) {
          reportFailure("scheduler: attempt mark (holding this cron back)", e);
        }
      }
      console.warn(`[scheduler] fan-out capped: firing ${batch.length}/${due.length} due crons this tick`);
    }
    for (const cron of batch) {
      if (stopped || observed !== epoch) break;
      try {
        await withTenant(cron.tenantId, () =>
          withCronLifecycle(cron.id, true, async () => {
            if (stopped || observed !== epoch) return;
            await fireThenAdvance(cron, t, cron.scheduledAt);
          }),
        );
      } catch (e) {
        reportFailure("scheduler: fire", e);
      }
    }
  };

  const tick = async (nowArg?: number): Promise<void> => {
    const t = nowArg ?? now();
    const observed = epoch;
    await withWork(() =>
      leaderLease.hold(TICK_LEASE_KEY, async () => {
        await fireDue(t, observed);
        await redriveHandedOffFires(t);
        await sweepStranded(t);
        await gcFires(t);
        await deps.sweepAsks?.(t).catch(reportFailureAs("scheduler: ask sweep", undefined));
      }),
    );
  };

  const makeSweeper = () =>
    createSweeper(() => tick().catch(reportFailureAs("scheduler: tick", undefined)), 1000, {
      label: "scheduler",
    });

  let sweeper = makeSweeper();

  function nextSlot(cron: Cron): number | undefined {
    return recoverNextFireAt(cron.schedule, cron.createdAt, cron.lastFiredAt, cron.nextFireAt);
  }

  function nextJob(cron: Cron): CronFireJob | undefined {
    const slot = nextSlot(cron);
    if (slot === undefined) return undefined;
    return {
      tenantId: currentTenant(),
      cronId: cron.id,
      scheduledAt: slot,
      ...(cron.deferUntil !== undefined ? { notBefore: cron.deferUntil } : {}),
    };
  }

  async function enqueueNext(cronId: string): Promise<void> {
    const cron = await deps.crons.get(cronId);
    if (!cron || cron.archived || !cron.enabled) return;
    const job = nextJob(cron);
    if (job) await deps.jobQueue!.enqueueFire(job);
  }

  async function fireJob(job: CronFireJob): Promise<void> {
    const observed = epoch;
    const cron = await deps.crons.get(job.cronId);
    if (!cron || cron.archived || !cron.enabled) return;
    const slot = nextSlot(cron);
    if (slot !== job.scheduledAt) return;
    const t = now();
    if (t < slot) {
      await deps.jobQueue!.enqueueFire(job);
      return;
    }
    if (isDeferred(cron, t)) {
      await deps.jobQueue!.enqueueFire({ ...job, notBefore: cron.deferUntil! });
      return;
    }
    if (stopped || observed !== epoch) return;
    const result = await withCronLifecycle(job.cronId, true, async () => {
      if (stopped || observed !== epoch) return;
      if (finalWatchSlot(cron, t)) {
        await fireThenAdvance(cron, t, slot);
        return;
      }
      if (!(await deps.crons.claimSlot(job.cronId, slot, t))) return;
      if (stopped || observed !== epoch) {
        await deps.crons.unclaimSlot(cron, slot, t, cron.lastFiredAt);
        return;
      }
      try {
        const { authzFailed, inFlight } = await fire(cron, t, `cron:${cron.id}:${slot}`, { scheduledAt: slot });
        if (authzFailed || inFlight) {
          await deps.crons.unclaimSlot(cron, slot, t, cron.lastFiredAt);
          if (inFlight) await deps.jobQueue!.enqueueFire({ ...job, notBefore: now() + BUSY_DEFER_MS });
          return;
        }
      } catch (e) {
        reportFailure("scheduler: fire", e);
        await deps.crons.unclaimSlot(cron, slot, t, cron.lastFiredAt);
        return;
      }
      await enqueueNext(job.cronId);
    });
    if (result === null) await enqueueNext(job.cronId);
  }

  async function reconcile(): Promise<void> {
    try {
      const horizon = now() + 2 * REPAIR_INTERVAL_MS;
      await claimThenBind(deps.crons.claimTenants, async () => {
        for (const cron of await deps.crons.list()) {
          if (stopped) return;
          if (cron.archived || !cron.enabled) continue;
          const job = nextJob(cron);
          if (job && fireJobStartsAt(job) <= horizon) await deps.jobQueue!.enqueueFire(job);
        }
      });
    } catch (e) {
      reportFailure("scheduler: reconcile", e);
    }
  }

  async function maintain(): Promise<void> {
    await redriveHandedOffFires(now());
    await sweepStranded(now());
    await gcFires(now());
    await deps.sweepAsks?.(now()).catch(reportFailureAs("scheduler: ask sweep", undefined));
  }

  let stopSignal = Promise.withResolvers<void>();
  const leaseGuard = createSweeper(
    () =>
      deps.jobQueue!.healthy()
        ? leaderLease.hold(TICK_LEASE_KEY, async (lost) => {
            let lockLost = false;
            void lost.then(() => (lockLost = true));
            let repairAt = 0;
            while (!stopped && !lockLost && deps.jobQueue!.healthy()) {
              if (Date.now() >= repairAt) {
                repairAt = Date.now() + REPAIR_INTERVAL_MS;
                await runQueueTask(reconcile);
              }
              await runQueueTask(maintain);
              await Promise.race([sleep(MAINTENANCE_INTERVAL_MS, { unref: true }), lost, stopSignal.promise]);
            }
          })
        : undefined,
    1000,
    { label: "scheduler lease guard", immediate: true },
  );

  let stopped = false;
  let epoch = 0;
  let started = false;
  let stopFailed = false;
  let starting: Promise<void> | null = null;
  let stopping: Promise<void> | null = null;
  let pausing: Promise<void> | null = null;
  const oldSweeps = new Set<Promise<void>>();
  const retireSweep = (work: Promise<void>) => {
    oldSweeps.add(work);
    void work.finally(() => oldSweeps.delete(work));
  };
  const pending = new Set<Promise<unknown>>();
  function track(work: Promise<void>): Promise<void> {
    pending.add(work);
    void work.finally(() => pending.delete(work));
    return work;
  }
  async function runQueueTask(work: () => Promise<void>): Promise<void> {
    if (stopped) return;
    const task = withWork(work);
    pending.add(task);
    try {
      await task;
    } finally {
      pending.delete(task);
    }
  }
  return {
    tick,
    async runNow(cronId, opts) {
      try {
        const preparing = withWork(async (): Promise<RunNowResult> => {
          const cron = await deps.crons.get(cronId);
          if (!cronEnabled(cron)) return { started: false, reason: "unavailable" };
          const t = now();
          const fireKey = `cron:${cron.id}:manual:${randomUUID()}`;
          const entry: CronFireLogEntry = {
            fireKey,
            threadRef: cronFireThreadRef(cron.id, fireKey),
            firedAt: t,
            status: "running",
            ...(opts?.webhookOrigin || cron.webhookOrigin ? { webhookOrigin: true } : {}),
          };
          const begin = await deps.crons.beginFire(cronId, entry, {
            exclusive: true,
            unlessFiredSince: opts?.unlessFiredSince,
          });
          if (!begin.begun) {
            if (begin.alreadyFired) return { started: false, reason: "already_fired" };
            return begin.running
              ? { started: false, reason: "already_running", running: begin.running }
              : { started: false, reason: "unavailable" };
          }
          const settled = track(
            withWork(() => withCronLifecycle(cron.id, false, () => fire(cron, t, fireKey, entry))).then(
              () => undefined,
              reportFailureAs("scheduler: manual fire", undefined, `cron=${cronId}`),
            ),
          );
          return { started: true, fireKey, settled };
        });
        pending.add(preparing);
        try {
          return await preparing;
        } finally {
          pending.delete(preparing);
        }
      } catch (error) {
        if (error instanceof WorkAdmissionClosed) return { started: false, reason: "unavailable" };
        throw error;
      }
    },
    async trialScript(cron, script) {
      let result: TurnResult | undefined;
      const outcome = await runTrigger(
        { ...triggerDeps, run: async (req) => (result = await deps.run(req)) },
        {
          ...cronTriggerAuthority(cron),
          input: script.command,
          fireKey: `cron:trial-${randomUUID()}`,
          surface: "cron",
          cronScript: script,
          cronScriptTrial: true,
        },
      );
      return result ?? { status: "refused", reason: outcome.note ?? "it did not run" };
    },
    notifyChanged(cronId) {
      if (!deps.jobQueue) return;
      void enqueueNext(cronId).catch(reportFailureAs("scheduler: cron enqueue", undefined, `cron=${cronId}`));
    },
    start(intervalMs) {
      if (started || stopping || pausing || stopFailed) return;
      started = true;
      stopped = false;
      stopSignal = Promise.withResolvers<void>();
      if (!deps.jobQueue) {
        sweeper.start(intervalMs);
        return;
      }
      const observed = epoch;
      starting = deps.jobQueue
        .start({
          onFire: (job) =>
            observed === epoch ? inTenant(job.tenantId, () => runQueueTask(() => fireJob(job))) : Promise.resolve(),
        })
        .then(
          () => {
            if (!stopped) leaseGuard.start();
          },
          (e: unknown) => {
            if (cronQueueMisconfigured(e))
              console.error(
                `[scheduler] misconfiguration: the cron job queue is not installed or this login cannot use it; run the migrations as the database owner (falling back to interval ticks): ${errMessage(e)}`,
              );
            else reportFailure("scheduler: cron job queue start (falling back to interval ticks)", e);
            if (!stopped) sweeper.start(intervalMs);
          },
        );
    },
    async ready() {
      await starting;
    },
    stopClaims() {
      if (pausing) return pausing;
      stopped = true;
      started = false;
      epoch++;
      stopSignal.resolve();
      retireSweep(sweeper.stop());
      sweeper = makeSweeper();
      const guard = leaseGuard.stop();
      pausing = (async () => {
        await starting?.catch(() => {});
        if (deps.jobQueue?.stopClaims) await deps.jobQueue.stopClaims();
        else await deps.jobQueue?.stop();
        await guard;
        stopFailed = false;
      })()
        .catch((error) => {
          stopFailed = true;
          throw error;
        })
        .finally(() => {
          pausing = null;
        });
      return pausing;
    },
    async drained() {
      while (oldSweeps.size || pending.size) await Promise.all([...oldSweeps, ...pending]);
    },
    stop() {
      if (stopping) return stopping;
      stopped = true;
      epoch++;
      stopSignal.resolve();
      started = false;
      const sweeps = [sweeper.stop(), leaseGuard.stop()];
      stopping = (async () => {
        await starting?.catch(() => {});
        if (deps.jobQueue?.stopClaims) await deps.jobQueue.stopClaims();
        await pausing;
        await Promise.all(sweeps);
        await Promise.all(oldSweeps);
        while (pending.size) await Promise.allSettled(pending);
        await deps.jobQueue?.stop();
        stopFailed = false;
      })()
        .catch((error: unknown) => {
          stopFailed = true;
          throw error;
        })
        .finally(() => {
          stopping = null;
        });
      return stopping;
    },
  };
}
