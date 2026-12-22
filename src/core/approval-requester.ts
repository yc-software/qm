import type { DurableMap } from "../persistence/durable-map.ts";
import type { PoolClient } from "../persistence/pg-pool.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { lockSession } from "../sessions/session-items.ts";
import type { EnqueueInput, EnqueueResult, RunStore } from "../runs/run-store.ts";
import type { AuditEvent, AuditLog } from "../audit/audit-log.ts";
import type { Tenant } from "../tenants/context.ts";
import {
  APPROVAL_LIFETIME_MS,
  type PendingApproval,
  type PendingApprovalRecord,
  type ScopeId,
  type TurnResult,
} from "../types.ts";
import { deleteApprovalCards } from "../surfaces/approval-store.ts";
import type { ExpiredApprovalWake } from "../triggers/approval-continuation.ts";
import { reportFailure, swallowAs } from "../util/errors.ts";
import { pgTextSafe } from "../util/text.ts";
import { redactCommand } from "../sandbox/exec-process-session.ts";
import { isSensitiveKey, maskSecretLiterals } from "../../plugins/chassis/src/redact-secrets.ts";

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

export function screenApprovalText(text: string): string {
  return redactCommand(maskSecretLiterals(text));
}

function projectInput(input: Record<string, unknown>) {
  let masked: "sensitive_key" | "secret_pattern" | undefined;
  let changed = false;
  function checkText(text: string) {
    if (pgTextSafe(text) !== text) changed = true;
  }
  function project(value: unknown, sensitive = false): unknown {
    if (sensitive) {
      masked ??= "sensitive_key";
      return "[redacted]";
    }
    if (typeof value === "string") {
      checkText(value);
      const safe = screenApprovalText(value);
      if (safe !== value) masked ??= "secret_pattern";
      return safe;
    }
    if (Array.isArray(value)) return value.map((item) => project(item));
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => {
          checkText(k);
          return [k, project(v, isSensitiveKey(k))];
        }),
      );
    return value;
  }
  return { visible: project(input) as Record<string, unknown>, masked, changed };
}

export function screenApprovalInput(
  input: Record<string, unknown>,
  incompleteInput?: PendingApproval["incompleteInput"],
) {
  const { visible, masked, changed } = projectInput(input);
  if (masked) return { visible, incompleteInput: masked };
  const json = JSON.stringify(input);
  if (screenApprovalText(json) !== json) return { visible, incompleteInput: "rescreen" as const };
  if (incompleteInput) return { visible, incompleteInput };
  if (changed || JSON.stringify(visible) !== json) return { visible, incompleteInput: "serialization" as const };
  return { visible, json };
}

export function visibleCall(
  record: Pick<PendingApprovalRecord, "call" | "incompleteInput">,
): Pick<PendingApproval, "call" | "incompleteInput"> {
  if (!record.call) return {};
  const { tool, input } = record.call;
  const { visible, incompleteInput } = screenApprovalInput(input, record.incompleteInput);
  const call = { tool, input: visible };
  return incompleteInput ? { call, incompleteInput } : { call: { ...call, complete: true } };
}

export function visibleApproval(record: PendingApprovalRecord) {
  const command = screenApprovalText(record.command);
  const incompleteInput: PendingApproval["incompleteInput"] =
    record.incompleteInput ?? (record.completeText && command !== record.command ? "secret_pattern" : undefined);
  return {
    command,
    ...(record.matched ? { matched: screenApprovalText(record.matched) } : {}),
    ...(record.summary ? { summary: screenApprovalText(record.summary) } : {}),
    ...(incompleteInput ? { incompleteInput } : {}),
    ...visibleCall(record),
  };
}

export const approvalStepBody = (record: PendingApprovalRecord): Record<string, unknown> => {
  const { command, summary, call } = visibleApproval(record);
  return {
    command,
    ...(record.purpose ? { purpose: record.purpose } : {}),
    ...(call ? { call: { tool: call.tool, input: call.input }, ...(summary ? { summary } : {}) } : {}),
  };
};

async function appendDeclinedResponse(
  sessions: Pick<SessionStore, "append">,
  requestId: string,
  record: PendingApprovalRecord,
  author: string,
  body: Record<string, unknown>,
  client?: PoolClient,
): Promise<void> {
  await sessions.append(
    { sessionId: record.sessionId },
    {
      kind: "ElicitationResponse",
      elicitId: requestId,
      approved: false,
      author,
      body: { ...approvalStepBody(record), ...body },
    },
    client,
  );
}

const declinedNote = (record: PendingApprovalRecord, note: string): string | undefined =>
  record.kind === "input" ? undefined : `${note}\nThe step: ${stepOf(record)}`;

async function appendHiddenNote(
  sessions: Pick<SessionStore, "append">,
  record: PendingApprovalRecord,
  text: string | undefined,
  client?: PoolClient,
): Promise<void> {
  if (text !== undefined)
    await sessions.append({ sessionId: record.sessionId }, { kind: "UserMessage", hidden: true, text }, client);
}

const claimLost = new Error("approval already settled");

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
  await appendHiddenNote(deps.sessions, record, declinedNote(record, undeliverableApprovalNote(failure)));
  return record;
}

export async function expireStaleApprovals(
  deps: {
    approvals: DurableMap<PendingApprovalRecord>;
    sessions: Pick<SessionStore, "append">;
    runs: Pick<RunStore, "enqueue"> & { announce(input: EnqueueInput, result: EnqueueResult): Promise<void> };
    audit: Pick<AuditLog, "record">;
    deliveries?: Parameters<typeof deleteApprovalCards>[0];
    wake?: ExpiredApprovalWake;
  },
  tenant: Tenant,
  scopeLabel: ScopeId,
): Promise<void> {
  const cutoff = Date.now() - APPROVAL_LIFETIME_MS;
  const expired: Array<[string, PendingApprovalRecord]> = [];
  const expire = async (id: string, record: PendingApprovalRecord): Promise<boolean> => {
    const text = declinedNote(record, expiredApprovalNote());
    const settle = (then: (client: PoolClient) => Promise<unknown>) =>
      deps.approvals.transaction(tenant, async (client) => {
        await lockSession(client, record.sessionId);
        if (!(await deps.approvals.deleteIf(id, (current) => current.createdAt === record.createdAt, client)))
          return false;
        await appendDeclinedResponse(
          deps.sessions,
          id,
          record,
          APPROVAL_EXPIRED_DECIDER,
          { declined: "expired" },
          client,
        );
        await then(client);
        return true;
      });
    let claimed: boolean | undefined;
    let attempted = false;
    const queue = async (input: EnqueueInput): Promise<EnqueueResult> => {
      attempted = true;
      let queued: EnqueueResult | undefined;
      claimed = await settle(async (client) => {
        queued = await deps.runs.enqueue(input, client);
      });
      if (!queued) throw claimLost;
      await deps.runs.announce(input, queued);
      return queued;
    };
    const woken =
      text !== undefined && deps.wake
        ? await deps.wake(id, record, text, queue).catch((error: unknown) => {
            if (error === claimLost) return false;
            if (attempted && claimed === undefined) throw error;
            reportFailure("approval expiry wake", error, id);
            return claimed === true;
          })
        : false;
    return (claimed ??= await settle((client) =>
      woken ? Promise.resolve() : appendHiddenNote(deps.sessions, record, text, client),
    ));
  };
  try {
    for (const [id, record] of await deps.approvals.entries()) {
      if (record.createdAt === undefined || record.createdAt >= cutoff) continue;
      const claimed = await expire(id, record).catch((error: unknown) => {
        reportFailure("approvals: expire", error, id);
        return false;
      });
      if (!claimed) continue;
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
    }
  } finally {
    if (deps.deliveries)
      await deleteApprovalCards(deps.deliveries, expired).catch(swallowAs("approvals: delete cards", undefined));
  }
}
