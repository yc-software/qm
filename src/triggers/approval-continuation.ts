import type { DurableMap } from "../persistence/durable-map.ts";
import type { PendingApprovalRecord, TurnRequest, TurnResult } from "../types.ts";
import type { RunStore } from "../runs/run-store.ts";
import { samePerson } from "../directory/person.ts";
import { conversationScope } from "../resolution/resolution-service.ts";
import { reportFailureAs } from "../util/errors.ts";
import { runTrigger, type TriggerDeps } from "./run-trigger.ts";
import { APPROVAL_SURFACE, replayableTurn } from "../surfaces/approval-cards.ts";
import { surfaceClient } from "../../plugins/chassis/src/client-surface.ts";

export type ApprovalContinuation = (
  decision: NonNullable<TurnRequest["approval"]>,
  actorId: string,
) => Promise<TurnResult>;

export function createApprovalContinuation(
  deps: TriggerDeps & { approvals: Pick<DurableMap<PendingApprovalRecord>, "get"> },
): ApprovalContinuation {
  return async (decision, actorId) => {
    const request = (await deps.approvals.get(decision.requestId))?.request;
    if (!request || !samePerson(request.actor.externalId, actorId))
      return {
        status: "refused",
        reason: "that approval request expired — ask again if you still want it to run",
        refusalKind: "approval_expired",
      };
    const origin = request.origin?.kind === "automation" ? request.origin : undefined;
    void runTrigger(deps, {
      owner: request.actor.externalId,
      ownerScopeId: conversationScope(request.conversation, request.actor.externalId),
      input: request.text,
      fireKey: `approval:${decision.requestId}:${decision.approved}`,
      surface: APPROVAL_SURFACE,
      threadRef: request.conversation.threadRef,
      approval: decision,
      ...(origin?.destination ? { destination: origin.destination } : {}),
      ...(origin?.requireCronApprovals ? { requireCronApprovals: true } : {}),
      ...(origin?.webhookOrigin ? { webhookOrigin: true } : {}),
      ...(request.botActor ? { botActor: true } : {}),
    }).catch(reportFailureAs("approval continuation", undefined, decision.requestId));
    return { status: "queued" };
  };
}

export type ExpiredApprovalWake = (
  requestId: string,
  record: PendingApprovalRecord,
  note: string,
  queue: RunStore["enqueue"],
) => Promise<boolean>;

export function createExpiredApprovalWake(deps: Pick<TriggerDeps, "run">): ExpiredApprovalWake {
  return async (requestId, { request, personAuthority }, note, queue) => {
    if (!request || !personAuthority || request.origin?.kind === "automation") return false;
    const { attachments: _attachments, clientSurface, ...turn } = replayableTurn(request);
    const woken = await deps.run(
      {
        ...turn,
        ...surfaceClient(turn.surface, clientSurface),
        text: note,
        displayText: "Approval expired",
        origin: { kind: "automation" },
        idempotencyKey: `approval:${requestId}:expired`,
        async: true,
      },
      queue,
    );
    return woken.status !== "refused";
  };
}
