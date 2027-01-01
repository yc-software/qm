import { canonicalJson } from "../../cli/src/canonical-json.ts";
import { newApprovalRecord } from "../core/orchestrator/approvals.ts";
import { approvedCallRunning } from "../core/orchestrator/earlier-approvals.ts";
import { approvalCardId, commandApprovalId, toolCallApprovalKey } from "../core/approval-id.ts";
import { approvalCallText } from "../agent/agent-tools/wrappers.ts";
import { carriesPersonAuthority } from "./artifact-share.ts";
import { answersPersonInChat, asWebhookWork, webhookMark } from "../core/turn-origin.ts";
import { API_ACTION_TOOL, approvedReplays } from "./contract.ts";
import { sendJson } from "./http.ts";
import { screenSignOff, type SignOffStep } from "../tools/sign-off.ts";
import { hashId } from "../util/crypto.ts";
import { fullAutonomyCall } from "../auto-pilot/full-autonomy.ts";
import { tenantOf, type ApiCtx } from "./routes/route.ts";

export interface ApiAction {
  method: string;
  path: string;
  body?: unknown;
  approvalContext?: unknown;
  decision?: unknown;
  signOffId?: string;
}

function requestAction(ctx: ApiCtx): ApiAction {
  return {
    method: ctx.method,
    path: `${ctx.url.pathname}${ctx.url.search}`,
    ...(ctx.body !== undefined && ctx.body !== null && ctx.body !== "" ? { body: ctx.body } : {}),
  };
}

function sameAction(a: unknown, b: ApiAction): boolean {
  return canonicalJson(a ?? null) === canonicalJson(b);
}

export async function actionApproved(
  ctx: ApiCtx,
  card: {
    summary: string | (() => Promise<string>);
    decision?: SignOffStep["decision"];
    incompleteInput?: SignOffStep["incompleteInput"];
    key?: string;
    approvalContext?: unknown;
  },
): Promise<boolean> {
  const claims = ctx.capability;
  if (!claims) return true;
  const { deps, res } = ctx;
  if (!ctx.url.pathname.startsWith("/v1/admin/") && (await fullAutonomyCall(deps, claims))) {
    const resource = typeof card.summary === "string" ? card.summary : await card.summary();
    const { actorId: principalId, scopeId: scopeLabel } = claims;
    const action = "command_approval.full_autonomy";
    deps.auditLog.record(tenantOf(ctx), { at: Date.now(), principalId, action, resource, scopeLabel, status: "ok" });
    return true;
  }
  const action = requestAction(ctx);
  const incompleteInput =
    card.decision === undefined
      ? card.incompleteInput
      : screenSignOff({
          summary: typeof card.summary === "string" ? card.summary : "",
          decision: card.decision,
          incompleteInput: card.incompleteInput,
        }).incompleteInput;
  if (card.key) action.signOffId = hashId([card.key], 64);
  if (incompleteInput) action.decision = { unavailable: incompleteInput };
  else if (card.decision !== undefined) action.decision = card.decision;
  if (card.approvalContext !== undefined) action.approvalContext = card.approvalContext;
  const presented = approvedReplays.get(ctx.req);
  if (presented && claims.sessionId && claims.runId && deps.sessions) {
    if (incompleteInput) {
      sendJson(res, 403, { error: "approval_incomplete", reason: incompleteInput });
      return false;
    }
    const items = await deps.sessions.getItems(claims.sessionId, { turnId: claims.runId });
    if (sameAction(approvedCallRunning(items, presented, claims.actorId)?.input, action)) return true;
    sendJson(res, 403, { error: "approval_mismatch", message: "That approval does not cover this exact request." });
    return false;
  }
  const run = claims.runId ? await deps.runs?.get(claims.runId) : null;
  if (!run || !claims.sessionId || !deps.approvals) {
    sendJson(res, 403, {
      error: "approval_unavailable",
      message: "This step needs an approval card, and this request isn't tied to a run that can carry one.",
    });
    return false;
  }
  const command = approvalCallText(`${action.method} ${action.path}`, action.decision ?? action.body);
  const approvalKey = toolCallApprovalKey(API_ACTION_TOOL, action);
  const requestId = commandApprovalId(claims.sessionId, command, approvalKey);
  if (!(await deps.approvals.get(requestId))) {
    const { origin: asked } = run.request;
    const marked = asked.kind === "automation" && webhookMark(claims).webhookOrigin;
    const origin = marked ? asWebhookWork(asked) : asked;
    const record = newApprovalRecord(
      {
        sessionId: claims.sessionId,
        command,
        incompleteInput,
        summary: typeof card.summary === "string" ? card.summary : await card.summary(),
        reason: "Needs your sign-off",
        approvalKey,
        kind: "approval",
        blocksInput: false,
        call: { tool: API_ACTION_TOOL, input: { ...action } },
      },
      { ...run.request, runId: run.id, origin },
      { session: false, always: false },
      carriesPersonAuthority(claims),
      answersPersonInChat(run.request, run.request.conversation.kind) ? run.id : undefined,
    );
    await deps.approvals.put(requestId, record);
  }
  sendJson(res, 202, {
    error: "approval_required",
    card: approvalCardId(approvalKey),
    message:
      "This step needs the person's sign-off, so an approval card for this exact request was sent to them. Approving it runs this request as-is and wakes you with the result; don't retry it.",
  });
  return false;
}

export function routeSignOff(ctx: ApiCtx) {
  let held = false;
  const signOff = async (summary: string) => {
    held = !(await actionApproved(ctx, { summary }));
    return !held;
  };
  return { signOff, held: () => held };
}
