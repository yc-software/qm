import { isObj } from "../util/objects.ts";
import { parseScopeId, type PendingApprovalRecord } from "../types.ts";
import type { KeychainApprovalView } from "../credentials/keychain-approval.ts";

export const APPROVAL_ACTION_IDS = ["hilo_allow_once", "hilo_allow_session", "hilo_allow_always", "hilo_deny"] as const;
export type ApprovalActionId = (typeof APPROVAL_ACTION_IDS)[number];

export const KEYCHAIN_ACTION_IDS = ["keychain_allow_once", "keychain_allow_always", "keychain_deny"] as const;
export type KeychainActionId = (typeof KEYCHAIN_ACTION_IDS)[number];

export const APPROVAL_REQUESTER_ONLY = "Only the person who requested this command can approve or deny it.";
export const AWAITING_APPROVAL = "This conversation is waiting on a pending approval.";

export interface PendingApproval {
  requestId: string;
  command: string;
  reason: string;
  purpose?: string;
  summary?: string;
  kind?: "approval" | "input";
  grantModes?: { session: boolean; always: boolean };
  grantCovers?: string;
  grantCaution?: string;
  originUrl?: string;
}

export interface CardButton {
  actionId: string;
  value: string;
  label: string;
  style?: "primary" | "danger";
}

const STANDING_CHOICES = [
  { mode: "session", label: "Allow session", where: "in this conversation" },
  { mode: "always", label: "Allow always", where: "in any conversation" },
] as const;

const standingChoices = (p: Pick<PendingApproval, "grantModes">) =>
  STANDING_CHOICES.filter((choice) => p.grantModes?.[choice.mode] !== false);

export function approvalButtons(p: Pick<PendingApproval, "requestId" | "grantModes">): CardButton[] {
  return [
    confirmButton(p.requestId, "once"),
    ...standingChoices(p).map(({ mode, label }) => ({ ...SCOPE_CONFIRM[mode], value: p.requestId, label })),
    denyButton(p.requestId),
  ];
}

export function denyButton(requestId: string): CardButton {
  return { actionId: "hilo_deny", value: requestId, label: "Deny", style: "danger" };
}

export type GrantScope = Exclude<ApprovalDecision, "deny">;

export const APPROVAL_SCOPE_ACTION_ID = "hilo_scope";

const GRANT_SCOPES = ["once", "session", "always"] as const satisfies readonly GrantScope[];

const SCOPE_CONFIRM: Record<GrantScope, { actionId: ApprovalActionId; label: string }> = {
  once: { actionId: "hilo_allow_once", label: "Allow once" },
  session: { actionId: "hilo_allow_session", label: "Allow for this conversation" },
  always: { actionId: "hilo_allow_always", label: "Allow always" },
};

export function offeredScopes(p: Pick<PendingApproval, "grantModes" | "grantCovers">): GrantScope[] {
  return p.grantCovers ? ["once", ...standingChoices(p).map(({ mode }) => mode)] : ["once"];
}

export function confirmButton(requestId: string, scope: GrantScope): CardButton {
  return { ...SCOPE_CONFIRM[scope], value: requestId, style: "primary" };
}

export function scopeChoiceValue(requestId: string, scope: GrantScope): string {
  return `${scope}:${requestId}`;
}

export function parseScopeChoice(value: string | undefined): { scope: GrantScope; requestId: string } | undefined {
  const cut = value?.indexOf(":") ?? -1;
  const scope = GRANT_SCOPES.find((known) => known === value?.slice(0, cut));
  return scope && value ? { scope, requestId: value.slice(cut + 1) } : undefined;
}

export function narrowerScope(a: GrantScope, b: GrantScope): GrantScope {
  return GRANT_SCOPES.indexOf(a) <= GRANT_SCOPES.indexOf(b) ? a : b;
}

export function scopeCoverage(scope: GrantScope, covers: string): string {
  if (scope === "once") return "Only this exact request.";
  return scope === "session"
    ? `${covers} won't ask again in this conversation.`
    : `${covers} won't ask again in any conversation.`;
}

export function grantedCoverage(scope: Exclude<GrantScope, "once">, covers: string): string {
  return scope === "session" ? `Covers ${covers} in this conversation.` : `Covers ${covers} in every conversation.`;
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
  decision: ApprovalDecision;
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

export function toolCallView(p: { command: string; summary?: string; kind?: string }): ToolCallView | null {
  if (p.kind === "input" || !p.summary || !p.command.startsWith(`${p.summary} {`)) return null;
  let params: unknown;
  try {
    params = JSON.parse(p.command.slice(p.summary.length + 1));
  } catch {
    return null;
  }
  if (!isObj(params) || Array.isArray(params)) return null;
  if (
    params.operation === "invoke" &&
    typeof params.tool === "string" &&
    isObj(params.arguments ?? {}) &&
    !Array.isArray(params.arguments)
  )
    return { label: p.summary, tool: params.tool, args: (params.arguments ?? {}) as Record<string, unknown> };
  return { label: p.summary, args: params };
}

export function plainWords(name: string): string {
  return name.replaceAll("_", " ").replaceAll("-", " ").trim();
}

export function toolWords(view: ToolCallView): string {
  const words = plainWords(view.tool ?? view.label);
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function approvalHeading(
  p: { purpose?: string; summary?: string },
  view: ToolCallView | null,
): string | undefined {
  return p.purpose?.trim() || (view ? toolWords(view) : p.summary?.trim()) || undefined;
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
  return { pending, duration, status };
}
