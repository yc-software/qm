import type { ErrorLog } from "../admin/error-log.ts";
import type { Tenant } from "../tenants/context.ts";
import type { PendingApproval, ScopeId } from "../types.ts";
import { isObj } from "../util/objects.ts";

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
const masked = "Some arguments were masked as possible secrets.";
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

function disclosureProblem(p: Disclosure, view = toolCallView(p)): keyof typeof disclosureProblems | undefined {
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

export function reportIncompleteDisclosures(
  tenant: Tenant,
  errors: ErrorLog,
  scopeLabel: ScopeId,
  approvals: PendingApproval[],
) {
  const reasons = new Set(approvals.map((p) => disclosureProblem(p)).filter(Boolean));
  if (reasons.size)
    errors.record(tenant, {
      category: "command_policy",
      code: "incomplete_disclosure",
      message: `Incomplete approval input: ${[...reasons].join(", ")}`,
      scopeLabel,
    });
}
