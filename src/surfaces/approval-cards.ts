import { canonicalJson } from "../../cli/src/canonical-json.ts";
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

export type { PendingApproval } from "../types.ts";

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

export function fileApprovalBatch(
  records: ReadonlyMap<string, Pick<PendingApprovalRecord, "cardBatch">>,
  members: string[],
) {
  const leader = members.at(-1)!;
  for (const id of members) {
    const record = records.get(id)!;
    if (members.length === 1) delete record.cardBatch;
    else record.cardBatch = id === leader ? { leader, members } : { leader };
  }
}

export function approvalsShown(calls: readonly PendingApproval[]): string {
  const details = calls.map((p) => canonicalJson({ requestId: p.requestId, ...approvalFields(p) }));
  return hashId(details, 32);
}

export function approvalCardValue(cardId: string, calls: readonly PendingApproval[]): string {
  return `${cardId}:${approvalsShown(calls)}`;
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
  options?: Record<string, unknown>;
}

export function toolCallView(p: {
  summary?: string;
  kind?: string;
  call?: PendingApproval["call"];
}): ToolCallView | null {
  const { call } = p;
  if (
    p.kind === "input" ||
    typeof call?.tool !== "string" ||
    !call.tool.trim() ||
    !isObj(call.input) ||
    Array.isArray(call.input)
  )
    return null;
  const params = call.input;
  const label =
    typeof params.action === "string" && p.summary === `${call.tool} ${params.action}` ? p.summary : call.tool;
  if (
    params.operation === "invoke" &&
    typeof params.tool === "string" &&
    params.tool.trim() &&
    (params.arguments === undefined || isObj(params.arguments)) &&
    !Array.isArray(params.arguments)
  ) {
    const { tool, operation: _operation, arguments: args, ...options } = params;
    return {
      label,
      tool,
      args: (args ?? {}) as Record<string, unknown>,
      ...(Object.keys(options).length ? { options } : {}),
    };
  }
  return { label, args: params };
}

type Disclosure = Pick<
  PendingApproval,
  "command" | "kind" | "completeText" | "incompleteInput" | "call" | "strictToolGrant"
>;
const masked = "Some arguments were masked as possible secrets. This can include commit IDs.";
const disclosureProblems = {
  sensitive_key: masked,
  secret_pattern: masked,
  rescreen: masked,
  repeated_secret: masked,
  destination: "The full destination is unavailable.",
  verification: "Webhook verification details are missing.",
  omitted: "Some action details are missing.",
  serialization: "The arguments changed during serialization.",
  flagged: "The full flagged message is unavailable.",
  missing_command: "The command is missing.",
  incomplete_call: "The full tool name or arguments are unavailable.",
  incomplete_grant: "The tool grant or proposed arguments are unavailable.",
  missing_text: "The full command or sign-off is unavailable.",
};

export function disclosureProblem(p: Disclosure, view = toolCallView(p)): keyof typeof disclosureProblems | undefined {
  if (p.kind === "input") return "flagged";
  if (!p.command?.trim()) return "missing_command";
  if (p.incompleteInput) return Object.hasOwn(disclosureProblems, p.incompleteInput) ? p.incompleteInput : "omitted";
  if (p.call && (!view || p.call.complete !== true)) return "incomplete_call";
  if (p.strictToolGrant) {
    const { tool, proposedInput } = p.strictToolGrant;
    if (p.call || typeof tool !== "string" || !tool.trim() || !isObj(proposedInput) || Array.isArray(proposedInput))
      return "incomplete_grant";
  } else if (!p.call && p.completeText !== "command" && p.completeText !== "signoff") return "missing_text";
  return undefined;
}

export function incompleteApprovalInput(p: Disclosure, view: ToolCallView | null): string | undefined {
  const code = disclosureProblem(p, view);
  return code && disclosureProblems[code];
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
