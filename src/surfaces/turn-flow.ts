import { errMessage, swallow } from "../util/errors.ts";
import { sleep } from "../util/async.ts";
import type { GoalNoticeView } from "./turn-presenters.ts";
import type { Delivery, TurnRequest, TurnRequestFields, TurnResult, WornPersona } from "../types.ts";
import { GENERIC_FAILURE_TEXT } from "../../plugins/chassis/src/failure-copy.ts";

class TurnFailure extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
  }
}

export function turnFailureText(err: unknown): string {
  return err instanceof TurnFailure ? err.message : GENERIC_FAILURE_TEXT;
}

export type CoreTurnBody = TurnRequestFields & { surface?: string; clientSurface?: never };

export function typedOffDesktop(origin: TurnRequestFields["origin"]): Pick<TurnRequestFields, "typedOn"> {
  return origin?.kind === "human" ? { typedOn: { desktopApp: false } } : {};
}

export function turnSurface(body: { surface?: string }): string {
  return body.surface ?? "slack";
}

export function repliesOffSlack(body: { surface?: string; deliveryTarget?: string }): boolean {
  return Boolean(body.deliveryTarget) && turnSurface(body) !== "slack";
}

export interface RunHooks {
  onReplying?(): void;
  onFirstBlock?(text: string, persona?: WornPersona): void;
  onSurfacePosted?(): void;
  onGoal?(goal: GoalNoticeView): void | Promise<void>;
}

export type SurfaceResult = TurnResult & { outboxOnly?: true };

export interface TurnCore {
  submitTurn(body: CoreTurnBody): Promise<TurnResult>;
  waitRun(runId: string, hooks?: RunHooks): Promise<SurfaceResult | null>;
  ackRunDelivery(runId: string): Promise<void>;
}

interface TurnHooks {
  deferDeliveryAck?: boolean;
  onQueued?: (runId: string) => void | Promise<void>;
  onSteered?: (runId: string) => void | Promise<void>;
  onReplying?: () => void;
  onFirstBlock?: (text: string, persona?: WornPersona) => void;
  onSurfacePosted?: () => void;
  onGoal?: (goal: GoalNoticeView) => void;
}

export interface TurnFlow {
  callCore(body: CoreTurnBody, hooks?: TurnHooks): Promise<SurfaceResult>;
  inFlightRuns: { add(runId: string): void; delete(runId: string): void; has(runId: string): boolean };
  ackRunDelivery(runId: string): void;
}

const ACK_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000];
const RUN_RECOVERY_GRACE_MS = 15_000;

export function drivenLive(request: Pick<TurnRequest, "liveReplies" | "approval">): boolean {
  return request.liveReplies === true && !request.approval;
}

export function runDeliveryId(d: Pick<Delivery, "idempotencyKey">): string | undefined {
  return d.idempotencyKey?.startsWith("run:") ? d.idempotencyKey.slice("run:".length) : undefined;
}

export function liveRunHoldsDelivery(
  inFlightRuns: Pick<TurnFlow["inFlightRuns"], "has">,
  d: Pick<Delivery, "idempotencyKey" | "createdAt">,
): boolean {
  const runId = runDeliveryId(d);
  if (!runId) return false;
  return (
    inFlightRuns.has(runId) || (typeof d.createdAt === "number" && Date.now() - d.createdAt < RUN_RECOVERY_GRACE_MS)
  );
}

export function createTurnFlow(core: TurnCore, label: string): TurnFlow {
  const inFlightRunPins = new Map<string, number>();
  const inFlightRuns = {
    add: (runId: string): void => void inFlightRunPins.set(runId, (inFlightRunPins.get(runId) ?? 0) + 1),
    delete: (runId: string): void => {
      const held = inFlightRunPins.get(runId) ?? 0;
      if (held <= 1) inFlightRunPins.delete(runId);
      else inFlightRunPins.set(runId, held - 1);
    },
    has: (runId: string): boolean => inFlightRunPins.has(runId),
  };

  function ackRunDelivery(runId: string): void {
    void (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await core.ackRunDelivery(runId);
          return;
        } catch (err) {
          if (attempt >= ACK_RETRY_DELAYS_MS.length) {
            console.error(
              `[${label}] delivery ack failed for run ${runId} (giving up — the poller re-delivers unacked runs):`,
              errMessage(err),
            );
            return;
          }
          await sleep(ACK_RETRY_DELAYS_MS[attempt]!);
        }
      }
    })().finally(() => inFlightRuns.delete(runId));
  }

  function coreFailure(err: unknown): Error {
    swallow(`${label}: core call`, err);
    if ((err as { code?: string })?.code === "run_stalled") {
      return new TurnFailure(
        "this request is taking unusually long — I'm still on it and will post the result here as soon as it finishes",
        err,
      );
    }
    return new TurnFailure(GENERIC_FAILURE_TEXT, err);
  }

  async function callCore(body: CoreTurnBody, hooks: TurnHooks = {}): Promise<SurfaceResult> {
    let queued: TurnResult;
    try {
      queued = await core.submitTurn({ async: true, ...body });
    } catch (err) {
      throw coreFailure(err);
    }
    if (queued.status !== "queued" || !queued.runId) return queued;
    if (queued.steered) {
      await hooks.onSteered?.(queued.runId);
      return { status: "silent", steered: true };
    }
    inFlightRuns.add(queued.runId);
    try {
      await hooks.onQueued?.(queued.runId);
      return await pollRun(queued.runId, hooks);
    } finally {
      inFlightRuns.delete(queued.runId);
    }
  }

  async function pollRun(runId: string, hooks: TurnHooks): Promise<SurfaceResult> {
    inFlightRuns.add(runId);
    let result: SurfaceResult | null;
    try {
      result = await core.waitRun(runId, {
        ...(hooks.onReplying ? { onReplying: hooks.onReplying } : {}),
        ...(hooks.onFirstBlock ? { onFirstBlock: hooks.onFirstBlock } : {}),
        ...(hooks.onSurfacePosted ? { onSurfacePosted: hooks.onSurfacePosted } : {}),
        ...(hooks.onGoal ? { onGoal: hooks.onGoal } : {}),
      });
    } catch (err) {
      inFlightRuns.delete(runId);
      throw coreFailure(err);
    }
    if (result?.outboxOnly) {
      inFlightRuns.delete(runId);
      return result;
    }
    if (result?.status === "refused" && result.refusalKind === "security_quarantine") {
      return result;
    }
    if (result && (result.status === "ok" || result.status === "refused" || result.status === "failed")) {
      if (!hooks.deferDeliveryAck) ackRunDelivery(runId);
    } else {
      inFlightRuns.delete(runId);
    }
    if (result) return result;
    throw new TurnFailure("the agent finished without producing a reply", undefined);
  }

  return { callCore, inFlightRuns, ackRunDelivery };
}
