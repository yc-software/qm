import type { Tenant } from "../tenants/context.ts";
import type { SubscribeOptions } from "../util/event-bus.ts";
import type { RunSignal, RunSignalStore } from "./run-signal-store.ts";
import type { StopScope, TurnOrigin, TurnResult } from "../types.ts";
import type { OrchestratorInput } from "../core/orchestrator.ts";
import { isPersonAuthored, spokenByPerson } from "../core/turn-origin.ts";
import { traceCarrier } from "../../plugins/chassis/src/error-reporting.ts";
import { sleep } from "../util/async.ts";

type RunStatus = "pending" | "running" | "done" | "failed";

export type RunPriority = 0 | 1 | 2;
export const MAX_PREEMPTIONS = 3;

export function withTraceCarrier(request: OrchestratorInput): OrchestratorInput {
  const { trace: _stale, ...rest } = request;
  const trace = request.swarm ? undefined : traceCarrier();
  return trace ? { ...rest, trace } : rest;
}

export function runPriority(request: OrchestratorInput, delegating: RunPriority | null): RunPriority {
  if (request.swarm || (request.delegatingRunId && delegating === null)) return 2;
  if (request.delegatingRunId) return delegating === 2 ? 2 : 1;
  return isPersonAuthored(request.origin.kind) || spokenByPerson(request.origin) ? 0 : 2;
}

export interface ReapEvent {
  runId: string;
  sessionId: string;
  workerId: string | null;
  attempts: number;
  errorAttempts: number;
  outcome: "requeued" | "parked";
}

export interface RunDeliveryState {
  replying?: boolean;
  editRef?: string;
}

export type RunStop =
  | { kind: "shutdown" }
  | { kind: "parked" }
  | { kind: "lease_expired" }
  | { kind: "error"; code?: string; status?: number };

export const PARKED: RunStop = { kind: "parked" };

export const CRASHED = { kind: "crashed" } as const;

export interface TurnPark {
  requested(): boolean;
  now(): void;
}

export function stopErrorCode(stop: RunStop | undefined): { errorCode?: string } {
  return stop?.kind === "error" && stop.code ? { errorCode: stop.code } : {};
}

export function handbackStop(shutdown: AbortSignal): RunStop {
  return shutdown.reason === PARKED ? PARKED : { kind: "shutdown" };
}

export interface Run {
  id: string;
  tenantId: string;
  sessionId: string;
  status: RunStatus;
  request: OrchestratorInput;
  result: TurnResult | null;
  deliveryState: RunDeliveryState | null;
  turnUserSeq: number | null;
  dedupKey: string | null;
  attempts: number;
  errorAttempts: number;
  maxAttempts: number;
  priority: RunPriority;
  preemptions: number;
  handbacks: number;
  leaseToken: string | null;
  leaseExpiresAt: number | null;
  workerId: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  lastStop?: RunStop | null;
  botLimited?: true;
}

export function botLimited(run: Pick<Run, "request" | "botLimited">): boolean {
  return run.request.botActor === true || run.botLimited === true;
}

interface TerminalCursor {
  finishedAt: number;
  id: string;
}

export interface EnqueueInput {
  sessionId: string;
  request: OrchestratorInput;
  dedupKey?: string;
  maxAttempts?: number;
}

export interface EnqueueResult {
  run: Run;
  deduped: boolean;
}

export const RUN_WAIT_FALLBACK_MS = 2_000;

export interface SessionWatch {
  changed(timeoutMs: number, signal?: AbortSignal): Promise<void>;
  close(): void;
}

type RehomedRequest = Partial<
  Pick<OrchestratorInput, "conversation" | "sessionParticipantIds" | "scopeVersion" | "modelAccount">
>;

export interface RunStore {
  readonly maxClaims?: number;

  subscribeAvailable?(listener: () => void, options?: SubscribeOptions & { pollMs?: number }): () => void;
  watchSession(sessionId: string): SessionWatch;

  enqueue(input: EnqueueInput): Promise<EnqueueResult>;
  getByDedupKey(dedupKey: string): Promise<Run | null>;

  claim(workerId: string, ttlMs: number, limit?: number): Promise<Run[]>;

  claimById(runId: string, workerId: string, ttlMs: number): Promise<Run | null>;

  personWaiting(createdBefore: number): Promise<boolean>;

  personWaitingIn(sessionIds: readonly string[], createdBefore: number): Promise<Set<string>>;

  heartbeat(runId: string, leaseToken: string, ttlMs: number): Promise<boolean>;

  releaseLease(runId: string, leaseToken: string, stop?: RunStop, retryAfter?: number): Promise<boolean>;

  complete(runId: string, leaseToken: string, result: TurnResult): Promise<boolean>;

  fail(
    runId: string,
    leaseToken: string,
    error: string,
    opts?: { retry?: boolean; retryAfterMs?: number; stop?: RunStop },
  ): Promise<{ requeued: boolean }>;

  setDeliveryState(runId: string, leaseToken: string | null, state: RunDeliveryState): Promise<boolean>;

  noteTurnUserSeq(runId: string, seq: number): Promise<boolean>;
  markBotLimited(tenant: Tenant, runId: string): Promise<void>;
  rehome(tenant: Tenant, runId: string, leaseToken: string, request: RehomedRequest): Promise<void>;
  rehomeInFlight(tenant: Tenant, requests: ReadonlyMap<string, RehomedRequest>): Promise<void>;

  activeForThreads(threadRefs: readonly string[]): Promise<Map<string, Run>>;
  lastFinishedForThreads(threadRefs: readonly string[]): Promise<Map<string, Run>>;
  pendingReturns(limit?: number, afterId?: string, threadRefs?: readonly string[]): Promise<Run[]>;
  terminalFinished(after: TerminalCursor, beforeMs: number, limit: number): Promise<Run[]>;
  markReturned(runId: string): Promise<void>;
  deferReturn(runId: string, delayMs: number): Promise<void>;

  onTerminal(listener: (run: Run) => void): void;

  get(runId: string): Promise<Run | null>;

  requestSources(
    tenant: Tenant,
    runIds: readonly string[],
  ): Promise<Map<string, { actorId: string; origin?: Pick<TurnOrigin, "kind">; surface?: string }>>;

  activeForThread(sessionId: string): Promise<Run | null>;

  inFlightForThreads(threadRefs: readonly string[]): Promise<Run[]>;

  inFlightForThread(sessionId: string): Promise<Run[]>;

  inFlight(tenant: Tenant, actorIds: string[]): Promise<Run[]>;

  withdraw(runId: string, opts?: { unstartedOnly?: boolean }): Promise<boolean>;
  steerQueued(
    queuedRunId: string,
    targetRunId: string,
    signal: RunSignal,
    signals: RunSignalStore,
  ): Promise<string | undefined>;

  editPendingText(runId: string, text: string, expectedText: string): Promise<boolean>;

  activeSessionIds(): Promise<string[]>;

  list(opts?: { limit?: number; threadRef?: string; surface?: string }): Promise<Run[]>;

  reapExpired(opts?: {
    maxAgeMs?: number;
    onReap?: (event: ReapEvent, tenant: Tenant) => void;
  }): Promise<{ requeued: number; parked: number }>;

  waitFor(runId: string, timeoutMs?: number): Promise<Run>;

  close?(): Promise<void>;
}

const TERMINAL = new Set<Run["status"]>(["done", "failed"]);
export function isTerminal(status: Run["status"]): boolean {
  return TERMINAL.has(status);
}

const IDLE_POLL_MS = 250;

export async function hasRunningRun(
  runs: Pick<RunStore, "inFlightForThread">,
  threadRef: string,
  exceptLeaseToken?: string,
): Promise<boolean> {
  return (await runs.inFlightForThread(threadRef)).some(
    (run) => run.status === "running" && (exceptLeaseToken === undefined || run.leaseToken !== exceptLeaseToken),
  );
}

export async function waitForNoRunningRun(
  runs: Pick<RunStore, "inFlightForThread">,
  threadRef: string,
  budgetMs: number,
  exceptLeaseToken?: string,
): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (await hasRunningRun(runs, threadRef, exceptLeaseToken)) {
    if (Date.now() >= deadline) return false;
    await sleep(Math.min(IDLE_POLL_MS, deadline - Date.now()), { unref: true });
  }
  return true;
}

export const STOP_RUN_WAIT_MS = 5_000;

export async function stopRun(
  runs: Pick<RunStore, "withdraw">,
  signals: Pick<RunSignalStore, "send"> | undefined,
  run: Pick<Run, "id" | "status">,
  opts?: { reason?: string; scope?: StopScope; unstartedOnly?: boolean },
): Promise<boolean> {
  if (run.status === "pending" && (await runs.withdraw(run.id, { unstartedOnly: opts?.unstartedOnly }))) return true;
  if (signals) {
    await signals.send(run.id, {
      kind: "abort",
      ...(opts?.reason ? { reason: opts.reason } : {}),
      ...(opts?.scope ? { scope: opts.scope } : {}),
    });
  }
  return false;
}

export async function waitForNoRunningRuns(
  runs: Pick<RunStore, "activeForThreads">,
  threadRefs: readonly string[],
  budgetMs: number,
): Promise<boolean> {
  if (!threadRefs.length) return true;
  const deadline = Date.now() + budgetMs;
  while ([...(await runs.activeForThreads(threadRefs)).values()].some((run) => run.status === "running")) {
    if (Date.now() >= deadline) return false;
    await sleep(Math.min(IDLE_POLL_MS, deadline - Date.now()), { unref: true });
  }
  return true;
}

export async function stopThreadsRuns(
  runs: Pick<RunStore, "inFlightForThreads" | "withdraw">,
  signals: Pick<RunSignalStore, "send"> | undefined,
  threadRefs: readonly string[],
  reason?: string,
): Promise<void> {
  for (const run of await runs.inFlightForThreads(threadRefs)) {
    await stopRun(runs, signals, run, reason ? { reason } : undefined);
  }
}

export function countedClaims(run: Pick<Run, "attempts" | "handbacks">): number {
  return run.attempts - run.handbacks;
}

export function errorParks(
  run: Pick<Run, "errorAttempts" | "maxAttempts" | "attempts" | "handbacks">,
  maxClaims?: number,
): boolean {
  return run.errorAttempts + 1 >= run.maxAttempts || (maxClaims !== undefined && countedClaims(run) >= maxClaims);
}

export function leaseLapsed(run: Pick<Run, "status" | "leaseExpiresAt">, asOf: number): boolean {
  return run.status === "running" && run.leaseExpiresAt !== null && run.leaseExpiresAt <= asOf;
}
