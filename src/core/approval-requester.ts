import type { DurableMap } from "../persistence/durable-map.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { AuditEvent, AuditLog } from "../audit/audit-log.ts";
import type { Tenant } from "../tenants/context.ts";
import { APPROVAL_LIFETIME_MS, type PendingApprovalRecord, type ScopeId, type TurnResult } from "../types.ts";
import { deleteApprovalCards } from "../surfaces/approval-store.ts";
import type { ExpiredApprovalWake } from "../triggers/approval-continuation.ts";
import { reportFailureAs, swallowAs } from "../util/errors.ts";

export const BOT_REQUESTER_APPROVAL_NOTE =
  "This request came from a bot or app, not a person. Only the person who asked can approve a step that needs approval, so no approval was requested and the step did not run. Continue without it, and tell the thread that a person has to ask for this step themselves.";

export const BOT_REQUESTER_REFUSAL =
  "This request came from a bot or app, and the next step needs a person's approval. A person has to ask for it directly.";

export function unavailableApprovalRefusal(
  audit: (event: Omit<AuditEvent, "at" | "principalId" | "scopeLabel">) => void,
  sessionId: string,
  command: string,
  reason: string,
  botRequester: boolean,
): TurnResult {
  audit({
    action: "command_approval.unavailable",
    resource: command,
    status: "refused",
    detail: JSON.stringify({ approvalOutcome: botRequester ? "requester_is_bot" : "no_approver", reason }),
  });
  return {
    status: "refused",
    sessionId,
    reason: botRequester
      ? BOT_REQUESTER_REFUSAL
      : `This step needs approval (${reason}) and has no person who can approve it, so it did not run.`,
    ...(botRequester ? { refusalKind: "approval_denied" as const } : {}),
  };
}

export const undeliverableApprovalNote = (failure: string): string =>
  `The approval request for this step could not be delivered to the person who asked (${failure}), so it was declined and the step did not run. Continue without it, and tell the thread that a person has to ask for this step themselves.`;

export const UNREACHABLE_APPROVAL_DECIDER = "system:approval-unreachable";

export const APPROVAL_EXPIRED_DECIDER = "system:approval-expired";

export const expiredApprovalNote = (): string =>
  `Nobody answered the approval card for this step within ${APPROVAL_LIFETIME_MS / 60_000} minutes, so it expired, its card was removed, and the step did not run. Decide what to do next: raise it again only if it is clearly still needed; otherwise a short note to the person is enough.`;

const stepOf = (record: PendingApprovalRecord): string =>
  record.screenedOutput ? record.command : (record.summary ?? record.command);

async function appendDeclinedResponse(
  sessions: Pick<SessionStore, "append">,
  requestId: string,
  record: PendingApprovalRecord,
  author: string,
  body: Record<string, unknown>,
): Promise<void> {
  await sessions.append(
    { sessionId: record.sessionId },
    {
      kind: "ElicitationResponse",
      elicitId: requestId,
      approved: false,
      author,
      body: {
        command: record.command,
        ...(record.purpose ? { purpose: record.purpose } : {}),
        ...(record.summary && record.call ? { summary: record.summary } : {}),
        ...body,
      },
    },
  );
}

async function notifyDeclined(
  sessions: Pick<SessionStore, "append">,
  record: PendingApprovalRecord,
  note: string,
  wake?: (text: string) => Promise<boolean>,
): Promise<void> {
  if (record.kind === "input") return;
  const text = `${note}\nThe step: ${stepOf(record)}`;
  if (await wake?.(text)) return;
  await sessions.append({ sessionId: record.sessionId }, { kind: "UserMessage", hidden: true, text });
}

export async function declineUnreachableApproval(
  deps: { approvals: DurableMap<PendingApprovalRecord>; sessions: Pick<SessionStore, "append"> },
  requestId: string,
  failure: string,
): Promise<PendingApprovalRecord | null> {
  const record = await deps.approvals.take(requestId);
  if (!record) return null;
  await appendDeclinedResponse(deps.sessions, requestId, record, UNREACHABLE_APPROVAL_DECIDER, {
    declined: "requester_unreachable",
    failure,
  });
  await notifyDeclined(deps.sessions, record, undeliverableApprovalNote(failure));
  return record;
}

export async function expireStaleApprovals(
  deps: {
    approvals: DurableMap<PendingApprovalRecord>;
    sessions: Pick<SessionStore, "append">;
    audit: Pick<AuditLog, "record">;
    deliveries?: Parameters<typeof deleteApprovalCards>[0];
    wake?: ExpiredApprovalWake;
  },
  tenant: Tenant,
  scopeLabel: ScopeId,
): Promise<void> {
  const cutoff = Date.now() - APPROVAL_LIFETIME_MS;
  const expired: Array<[string, PendingApprovalRecord]> = [];
  try {
    for (const [id, record] of await deps.approvals.entries()) {
      if (record.createdAt === undefined || record.createdAt >= cutoff) continue;
      if (!(await deps.approvals.deleteIf(id, (current) => current.createdAt === record.createdAt))) continue;
      try {
        await appendDeclinedResponse(deps.sessions, id, record, APPROVAL_EXPIRED_DECIDER, { declined: "expired" });
      } catch (error) {
        await deps.approvals
          .insertIfAbsent(id, record)
          .catch(reportFailureAs("approvals: restore expired card", undefined, id));
        throw error;
      }
      expired.push([id, record]);
      deps.audit.record(tenant, {
        at: Date.now(),
        principalId: "system",
        action: "command_approval.expire",
        resource: id,
        scopeLabel,
        status: "ok",
        detail: JSON.stringify({
          lifetimeMs: APPROVAL_LIFETIME_MS,
          kind: record.kind ?? "approval",
          command: stepOf(record),
          sessionId: record.sessionId,
          requester: record.request?.actor.externalId,
        }),
      });
      await notifyDeclined(
        deps.sessions,
        record,
        expiredApprovalNote(),
        deps.wake && ((text) => deps.wake!(id, record, text)),
      );
    }
  } finally {
    if (deps.deliveries && expired.length)
      await deleteApprovalCards(deps.deliveries, expired).catch(swallowAs("approvals: delete cards", undefined));
  }
}
