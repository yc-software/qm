import type { Tenant } from "../tenants/context.ts";
import type { PoolClient } from "../persistence/pg-pool.ts";
import type { SubscribeOptions } from "../util/event-bus.ts";
import type { RunSignal, RunSignalStore } from "./run-signal-store.ts";
import type { TurnOrigin, TurnResult } from "../types.ts";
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

export const HOP_OFF: RunStop = { kind: "shutdown" };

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

export interface ApprovalDecisionsInFlight {
  decided: Map<string, number>;
  replies: Array<{ threadRef: string; actor: string; at: number }>;
}

export const LINKED_REQUEST_FIELDS = [
  "actor",
  "origin",
  "surface",
  "conversation",
  "sessionSenderId",
  "delegatingRunId",
  "botActor",
  "approval",
  "proactiveOpener",
  "envelopeWrapped",
  "displayText",
  "typedOn",
] as const satisfies readonly (keyof OrchestratorInput)[];

export type LinkedRun = Pick<Run, "id" | "sessionId" | "createdAt"> & {
  request: Pick<OrchestratorInput, (typeof LINKED_REQUEST_FIELDS)[number]>;
};

export interface RunStore {
  readonly maxClaims?: number;

  subscribeAvailable?(listener: () => void, options?: SubscribeOptions & { pollMs?: number }): () => void;
  watchSession(sessionId: string): SessionWatch;

  enqueue(input: EnqueueInput, client?: PoolClient): Promise<EnqueueResult>;
  getByDedupKey(dedupKey: string, client?: PoolClient): Promise<Run | null>;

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
  approvalDecisionsInFlight(tenant: Tenant, threadRefs: readonly string[]): Promise<ApprovalDecisionsInFlight>;
  hasRunningForThreads(tenant: Tenant, threadRefs: readonly string[]): Promise<boolean>;
  lastFinishedForThreads(threadRefs: readonly string[]): Promise<Map<string, Run>>;
  pendingReturns(limit?: number, afterId?: string, threadRefs?: readonly string[]): Promise<Run[]>;
  terminalFinished(after: TerminalCursor, beforeMs: number, limit: number): Promise<Run[]>;
  markReturned(runId: string): Promise<void>;
  deferReturn(runId: string, delayMs: number): Promise<void>;

  onTerminal(listener: (run: Run) => void): void;

  get(runId: string): Promise<Run | null>;
  lineage(tenant: Tenant, runId: string): Promise<LinkedRun[]>;

  requestSources(
    tenant: Tenant,
    runIds: readonly string[],
  ): Promise<
    Map<string, { actorId: string; origin?: Pick<TurnOrigin, "kind">; surface?: string; delegatingRunId?: string }>
  >;

  activeForThread(sessionId: string): Promise<Run | null>;

  inFlightForThread(sessionId: string): Promise<Run[]>;
  inFlightForThreads(threadRefs: readonly string[]): Promise<Run[]>;

  inFlight(tenant: Tenant, actorIds: string[]): Promise<Run[]>;

  withdraw(runId: string, opts?: { unstartedOnly?: boolean }): Promise<boolean>;
  withdrawPendingForThreads(tenant: Tenant, threadRefs: readonly string[]): Promise<number>;
  steerQueued(tenant: Tenant, queuedRunId: string, targetRunId: string, signal: RunSignal): Promise<string | undefined>;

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

async function pollUntilIdle(busy: () => Promise<boolean>, budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (await busy()) {
    if (Date.now() >= deadline) return false;
    await sleep(Math.min(IDLE_POLL_MS, deadline - Date.now()), { unref: true });
  }
  return true;
}

export async function waitForNoRunningRun(
  runs: Pick<RunStore, "inFlightForThread">,
  threadRef: string,
  budgetMs: number,
  exceptLeaseToken?: string,
): Promise<boolean> {
  return pollUntilIdle(() => hasRunningRun(runs, threadRef, exceptLeaseToken), budgetMs);
}

export const STOP_RUN_WAIT_MS = 5_000;

export async function waitForNoRunningRuns(
  tenant: Tenant,
  runs: Pick<RunStore, "hasRunningForThreads">,
  threadRefs: readonly string[],
  budgetMs: number,
): Promise<boolean> {
  if (!threadRefs.length) return true;
  return pollUntilIdle(() => runs.hasRunningForThreads(tenant, threadRefs), budgetMs);
}

export async function stopThreadsRuns(
  tenant: Tenant,
  runs: Pick<RunStore, "withdrawPendingForThreads" | "activeForThreads">,
  signals: Pick<RunSignalStore, "send"> | undefined,
  threadRefs: readonly string[],
  reason?: string,
): Promise<void> {
  if (!threadRefs.length) return;
  await runs.withdrawPendingForThreads(tenant, threadRefs);
  if (!signals) return;
  const remaining = await runs.activeForThreads(threadRefs);
  await Promise.all(
    [...remaining.values()]
      .filter((run) => run.status === "running")
      .map((run) => signals.send(run.id, { kind: "abort", ...(reason ? { reason } : {}) })),
  );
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
