import type { ApprovedToolCall } from "../../agent/agent.ts";
import { APPROVAL_SURFACE } from "../../surfaces/approval-cards.ts";
import { headSlice } from "../../util/text.ts";
import { buildEventWakeEnvelope } from "../../wake/wake-envelope.ts";

export const approverName = (actor: { displayName?: string }): string =>
  actor.displayName?.trim() || "The requesting human";

const ACT_ON_CONVERSATION_NOW =
  "Act on the conversation as it stands now: if anyone has since told you to stop, hold or change course, follow that.";

function ranCallsSaid(
  calls: readonly ApprovedToolCall[],
  approver: string,
): { why: string; dont: string; from: string } {
  const tools = [...new Set(calls.map((call) => `\`${call.tool}\` `))].join("and ");
  return calls.length < 2
    ? {
        why: `${approver} approved the pending call. QM then made that call itself, exactly as approved: the ${tools}tool call and its result (or the error that stopped it) recorded just before this message are QM's doing on that approval, not a call you made, and nothing was bypassed.`,
        dont: "Do not make that call again.",
        from: "carry on from that result",
      }
    : {
        why: `${approver} approved ${calls.length} pending calls together. QM then made each one itself, exactly as approved: the ${tools}tool calls and their results (or the errors that stopped them) recorded just before this message are QM's doing on that approval, not calls you made, and nothing was bypassed.`,
        dont: "Do not make any of those calls again.",
        from: "carry on from those results",
      };
}

function allowedSaid(operations: readonly string[], approver: string): { why: string; make: string } {
  const one = operations.length < 2;
  return {
    why: `${approver} approved ${one ? "the pending operation" : `${operations.length} pending operations`}, which ${one ? "has" : "have"} not run: ${operations.map((op) => headSlice(op, 2_000)).join("; ")}\nThe approval covers making ${one ? "it" : "them"} now.`,
    make: `make ${one ? "it" : "them"} now, exactly as approved, without asking for the same approval again`,
  };
}

export function approvedWake(
  calls: readonly ApprovedToolCall[],
  operations: readonly string[],
  approver: string,
): string {
  const ran = calls.length || !operations.length ? ranCallsSaid(calls, approver) : undefined;
  const allowed = operations.length ? allowedSaid(operations, ran ? `${approver} also` : approver) : undefined;
  const otherwise = [ran?.from, allowed?.make].filter(Boolean).join(", and ");
  return buildEventWakeEnvelope({
    reason: "approval",
    surface: APPROVAL_SURFACE,
    attrs: { status: "approved" },
    at: new Date(),
    why: [ran?.why, allowed?.why].filter(Boolean).join(" "),
    instructions: [
      allowed
        ? "This is a notification, not an order to redo the earlier request."
        : "This is a notification, not an order to resume or repeat anything.",
      ran?.dont,
      ACT_ON_CONVERSATION_NOW,
      `Otherwise ${otherwise}. All other permission and screening checks remain in force.`,
    ]
      .filter(Boolean)
      .join(" "),
  });
}

export const declinedNote = (operation: string): string =>
  `The requesting human declined this pending operation, so it did not run: ${operation}\nDo not retry it unless they ask again.`;

export function declinedApprovalWake(operations: readonly string[]): string {
  return buildEventWakeEnvelope({
    reason: "approval",
    surface: APPROVAL_SURFACE,
    attrs: { status: "declined" },
    at: new Date(),
    why: declinedNote(operations.join("; ")),
    instructions: `${ACT_ON_CONVERSATION_NOW} Otherwise carry on with what does not need it, or finish and say what was declined.`,
  });
}
