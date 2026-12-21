import type { ApprovedToolCall } from "../../agent/agent.ts";
import { samePerson } from "../../directory/person.ts";
import type { Item } from "../../sessions/items.ts";

export interface EarlierApprovals {
  decided: Set<string>;
  unstarted: Array<{ call: ApprovedToolCall; approvalKey: string }>;
  declined: Map<string, string>;
  allowed: Map<string, { operation: string; approvalKey: string }>;
}

export function approvedRequestsStarted(items: readonly Item[]): Set<string> {
  return new Set(
    items.flatMap((item) =>
      item.kind === "ToolCall" && typeof item.body.approvedRequestId === "string" ? [item.body.approvedRequestId] : [],
    ),
  );
}

function approvedDecisions(
  items: readonly Item[],
  actorId: string,
): Map<string, { call: ApprovedToolCall; approvalKey: string }> {
  const decisions = new Map<string, { call: ApprovedToolCall; approvalKey: string }>();
  for (const item of items) {
    if (item.kind !== "ElicitationResponse" || item.approved !== true) continue;
    if (!samePerson(item.author ?? undefined, actorId)) continue;
    const call = item.body.call as ApprovedToolCall | undefined;
    const approvalKey = item.body.approvalKey;
    if (!call || call.requestId !== item.elicitId || typeof approvalKey !== "string") continue;
    if (!decisions.has(call.requestId)) decisions.set(call.requestId, { call, approvalKey });
  }
  return decisions;
}

const actedAfter = (items: readonly Item[], seq: number): boolean =>
  items.some((item) => item.kind === "ToolCall" && item.seq > seq);

export function approvedCallsOnEarlierAttempt(items: readonly Item[], actorId: string): EarlierApprovals {
  const started = approvedRequestsStarted(items);
  const decisions = approvedDecisions(items, actorId);
  return {
    decided: new Set(decisions.keys()),
    unstarted: [...decisions.values()].filter(({ call }) => !started.has(call.requestId)),
    declined: new Map(
      items.flatMap((item) =>
        item.kind === "ElicitationResponse" &&
        item.approved === false &&
        typeof item.body.summary === "string" &&
        samePerson(item.author ?? undefined, actorId)
          ? [[item.elicitId, item.body.summary] as const]
          : [],
      ),
    ),
    allowed: new Map(
      items.flatMap((item) =>
        item.kind === "ElicitationResponse" &&
        item.approved === true &&
        !item.body.call &&
        typeof item.body.command === "string" &&
        typeof item.body.approvalKey === "string" &&
        samePerson(item.author ?? undefined, actorId) &&
        !actedAfter(items, item.seq)
          ? [
              [
                item.elicitId,
                {
                  operation: typeof item.body.summary === "string" ? item.body.summary : item.body.command,
                  approvalKey: item.body.approvalKey,
                },
              ] as const,
            ]
          : [],
      ),
    ),
  };
}

export function approvedCallRunning(
  items: readonly Item[],
  requestId: string,
  actorId: string,
): ApprovedToolCall | undefined {
  const started = items.find((item) => item.kind === "ToolCall" && item.body.approvedRequestId === requestId);
  if (
    started?.kind !== "ToolCall" ||
    items.some((item) => item.kind === "ToolResult" && item.callId === started.callId)
  )
    return undefined;
  return approvedDecisions(items, actorId).get(requestId)?.call;
}
