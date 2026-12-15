import { canonicalJson } from "../../cli/src/canonical-json.ts";
import { hashId } from "../util/crypto.ts";

export function commandApprovalId(sessionId: string, command: string, approvalKey?: string, runId?: string): string {
  const parts = approvalKey ? [sessionId, command, approvalKey] : [sessionId, command];
  return hashId(runId ? [...parts, `run:${runId}`] : parts);
}

export function inputApprovalId(sessionId: string, request: unknown): string {
  return hashId([sessionId, "security-screen", canonicalJson(request ?? null)]);
}

export function flaggedInputGrant(session: { surface?: string } | null | undefined, turnSurface: string | undefined) {
  const conversation = session?.surface ?? turnSurface ?? "unknown";
  const source = turnSurface ?? conversation;
  const unit = source === conversation ? conversation : `${conversation}:${source}`;
  const place = source === conversation ? conversation : `${conversation} from ${source}`;
  return { key: `security-screen:${unit}`, place };
}

const TOOL_CALL_APPROVAL_PREFIX = "tool-call:";

export function toolCallApprovalKey(tool: string, params: unknown): string {
  return `${TOOL_CALL_APPROVAL_PREFIX}${hashId([tool, canonicalJson(params ?? null)], 64)}`;
}

const TOOL_GRANT_PREFIX = "tool-grant:";

export function toolGrantKey(unit: string): string {
  return `${TOOL_GRANT_PREFIX}${unit}`;
}

export function isToolGrantKey(key: string): boolean {
  return key.startsWith(TOOL_GRANT_PREFIX);
}

export function approvalCardId(callKey: string): string {
  return callKey.slice(TOOL_CALL_APPROVAL_PREFIX.length, TOOL_CALL_APPROVAL_PREFIX.length + 12);
}

export function approvedCallId(requestId: string, issuedAt: number): string {
  return `approved_${requestId}_${issuedAt}`;
}
