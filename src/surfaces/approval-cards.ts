import { hashId } from "../util/crypto.ts";
import { isObj } from "../util/objects.ts";
import { parseScopeId, type PendingApproval, type PendingApprovalRecord } from "../types.ts";
import type { KeychainApprovalView } from "../credentials/keychain-approval.ts";

export const APPROVAL_ACTION_IDS = ["hilo_allow_once", "hilo_allow_session", "hilo_allow_always", "hilo_deny"] as const;
export type ApprovalActionId = (typeof APPROVAL_ACTION_IDS)[number];

export const APPROVAL_REVIEW_ACTION_IDS = ["hilo_review", "hilo_review_prev", "hilo_review_next"] as const;

export const KEYCHAIN_ACTION_IDS = ["keychain_allow_once", "keychain_allow_always", "keychain_deny"] as const;
export type KeychainActionId = (typeof KEYCHAIN_ACTION_IDS)[number];

export const APPROVAL_REQUESTER_ONLY = "Only the person who requested this command can approve or deny it.";
export const AWAITING_APPROVAL = "This conversation is waiting on a pending approval.";

export const APPROVAL_SURFACE = "approval";

export function approvalFields(p: Partial<PendingApproval> & { command: string }): Omit<PendingApproval, "requestId"> {
  return {
    command: p.command,
    reason: p.reason ?? "requires approval",
    ...(p.completeText ? { completeText: p.completeText } : {}),
    ...(p.incompleteInput ? { incompleteInput: p.incompleteInput } : {}),
    ...(p.strictToolGrant ? { strictToolGrant: p.strictToolGrant } : {}),
    ...(p.matched ? { matched: p.matched } : {}),
    ...(p.purpose ? { purpose: p.purpose } : {}),
    ...(p.summary ? { summary: p.summary } : {}),
    ...(p.kind ? { kind: p.kind } : {}),
    ...(p.grantModes ? { grantModes: p.grantModes } : {}),
    ...(p.grantCovers ? { grantCovers: p.grantCovers } : {}),
    ...(p.grantCaution ? { grantCaution: p.grantCaution } : {}),
    ...(p.call ? { call: p.call } : {}),
  };
}

export interface CardButton {
  actionId: string;
  value: string;
  label: string;
  style?: "primary" | "danger";
}

const STANDING_CHOICES = [
  { mode: "session", actionId: "hilo_allow_session", label: "Allow session", where: "in this conversation" },
  { mode: "always", actionId: "hilo_allow_always", label: "Allow always", where: "in any conversation" },
] as const;

const standingChoices = (p: Pick<PendingApproval, "grantModes">) =>
  STANDING_CHOICES.filter((choice) => p.grantModes?.[choice.mode] !== false);

export function approvalButtons(p: Pick<PendingApproval, "requestId" | "grantModes">): CardButton[] {
  return [
    { actionId: "hilo_allow_once", value: p.requestId, label: "Allow once", style: "primary" },
    ...standingChoices(p).map(({ actionId, label }) => ({ actionId, value: p.requestId, label })),
    { actionId: "hilo_deny", value: p.requestId, label: "Deny", style: "danger" },
  ];
}

export function approvalsShown(requestIds: readonly string[]): string {
  return hashId(requestIds, 12);
}

export function approvalCardValue(cardId: string, requestIds: readonly string[]): string {
  return `${cardId}:${approvalsShown(requestIds)}`;
}

export function parseApprovalCardValue(value: string): { cardId: string; shown?: string } {
  const [cardId = "", shown] = value.split(":");
  return shown === undefined ? { cardId } : { cardId, shown };
}

export function grantCoverageNote(
  p: Pick<PendingApproval, "grantModes" | "grantCovers" | "grantCaution">,
  code: (text: string) => string,
): string {
  const choices = standingChoices(p);
  if (!p.grantCovers || !choices.length) return "";
  const caution = p.grantCaution && choices.some((choice) => choice.mode === "always") ? ` ⚠️ ${p.grantCaution}` : "";
  return `${code(p.grantCovers)}: ${choices.map(({ label, where }) => `${label} stops asking ${where}`).join("; ")}.${caution}`;
}

type ReplayedFields = "async" | "idempotencyKey" | "redeliveryKey" | "approval";

export function replayableTurn<T extends object>(request: T): Omit<T, ReplayedFields> {
  const {
    async: _async,
    idempotencyKey: _idempotencyKey,
    redeliveryKey: _redeliveryKey,
    approval: _approval,
    ...turn
  } = request as T & Partial<Record<ReplayedFields, unknown>>;
  return turn;
}

export type ApprovalDecision = "deny" | "once" | "session" | "always";

export function approvalDecision(actionId: ApprovalActionId): ApprovalDecision {
  if (actionId === "hilo_allow_once") return "once";
  if (actionId === "hilo_allow_session") return "session";
  if (actionId === "hilo_allow_always") return "always";
  return "deny";
}

export interface ApprovalDecisionRecord {
  decision: Exclude<ApprovalDecision, "session">;
  state: "pending" | "done" | "inactive";
}

export const APPROVAL_DECISION_LABEL: Record<ApprovalDecision, string> = {
  deny: "Denied",
  once: "Allowed once",
  session: "Allowed for this conversation",
  always: "Allowed always",
};

export interface ToolCallView {
  label: string;
  tool?: string;
  args: Record<string, unknown>;
}

export function toolCallView(p: {
  command: string;
  summary?: string;
  kind?: string;
  call?: PendingApproval["call"];
}): ToolCallView | null {
  if (p.kind === "input" || !p.call || !p.summary || !p.command.startsWith(`${p.summary} {`)) return null;
  const params = p.call.input;
  if (
    params.operation === "invoke" &&
    typeof params.tool === "string" &&
    isObj(params.arguments ?? {}) &&
    !Array.isArray(params.arguments)
  )
    return { label: p.summary, tool: params.tool, args: (params.arguments ?? {}) as Record<string, unknown> };
  return { label: p.summary, args: params };
}

export function argText(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
}

export function approvalDeliveryKey(id: string, record: Pick<PendingApprovalRecord, "createdAt">): string {
  return `command-approval:${id}:${record.createdAt ?? 0}`;
}

export function keychainButtons(ask: { id: string; requestedMode?: "once" | "standing" }): CardButton[] {
  const once: CardButton = { actionId: "keychain_allow_once", value: ask.id, label: "Allow once" };
  const always: CardButton = { actionId: "keychain_allow_always", value: ask.id, label: "Allow" };
  const [first, second] = ask.requestedMode === "once" ? [once, always] : [always, once];
  return [
    { ...first!, style: "primary" },
    second!,
    { actionId: "keychain_deny", value: ask.id, label: "Deny", style: "danger" },
  ];
}

export function keychainDecision(actionId: KeychainActionId): "once" | "standing" | "deny" {
  if (actionId === "keychain_allow_once") return "once";
  return actionId === "keychain_allow_always" ? "standing" : "deny";
}

export function keychainCardWording(view: KeychainApprovalView): {
  pending: boolean;
  standing: string;
  duration: string;
  status: string;
} {
  const { ask } = view;
  const pending = ask.status === "pending";
  const { kind } = parseScopeId(ask.requesterScopeId);
  let audience = "this group";
  if (kind === "personal") audience = "your personal conversations";
  if (kind === "channel") audience = "this channel";
  const standing = `ongoing access across ${audience}`;
  const duration = pending ? ` (${ask.requestedMode === "once" ? "one-time access" : standing})` : "";
  let status = "This request expired.";
  if (ask.status === "approved") status = `Approved — ${view.mode === "standing" ? standing : "one-time access"}.`;
  if (ask.status === "declined") status = "Denied.";
  return { pending, standing, duration, status };
}
