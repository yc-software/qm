import { approvalCardId, toolCallApprovalKey, toolGrantKey } from "../../core/approval-id.ts";
import { screenApprovalInput, screenApprovalText } from "../../core/approval-requester.ts";
import { canonicalJson } from "../../../cli/src/canonical-json.ts";
import { type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { tracePhase } from "../../../plugins/chassis/src/error-reporting.ts";
import { errMessage, reportFailure, swallow, swallowAs } from "../../util/errors.ts";
import { isObj } from "../../util/objects.ts";
import { withAbort } from "../../util/async.ts";
import type { ApprovalGrantContext, ApprovalGrantUnit } from "../../types.ts";
import { toolReplayText } from "../replay.ts";
import type { ToolContextRef } from "../agent-tools.ts";
import { blockedForApprovalText, type ToolKit } from "./kit.ts";

const RETRY_SAFE_FIELD = "retrySafe";

const RETRY_SAFE_SCHEMA = Type.Optional(
  Type.Boolean({
    description:
      "true if re-running this call is harmless (read or idempotent); false if it repeats a side effect like sending, charging or creating.",
  }),
);
const RERUN_INPUT_MAX_CHARS = 4_000;

export interface RetryMark {
  safe: boolean;
  rerun?: { tool: string; input: Record<string, unknown> };
}

function withInjectedField(parameters: unknown, field: string, schema: TSchema): unknown | null {
  if (!isObj(parameters) || parameters.type !== "object" || !isObj(parameters.properties)) return null;
  if (field in parameters.properties) return null;
  return { ...parameters, properties: { ...parameters.properties, [field]: schema } };
}

function stripField(params: unknown, field: string): { params: unknown; value?: unknown } {
  if (!isObj(params) || !(field in params)) return { params };
  const { [field]: value, ...rest } = params;
  return { params: rest, value };
}

export function withRetrySafety(tool: ToolDefinition, marks: Map<string, RetryMark>): ToolDefinition {
  const parameters = withInjectedField(tool.parameters, RETRY_SAFE_FIELD, RETRY_SAFE_SCHEMA);
  if (!parameters) return tool;
  const inner = tool.execute.bind(tool);
  return {
    ...tool,
    parameters: parameters as ToolDefinition["parameters"],
    async execute(callId: string, params: unknown, ...rest: unknown[]) {
      const stripped = stripField(params, RETRY_SAFE_FIELD);
      if (typeof stripped.value === "boolean" && isObj(stripped.params)) {
        const replayable = stripped.value && JSON.stringify(stripped.params).length <= RERUN_INPUT_MAX_CHARS;
        marks.set(callId, {
          safe: stripped.value,
          ...(replayable ? { rerun: { tool: tool.name, input: stripped.params } } : {}),
        });
      }
      try {
        return await (inner as (...args: unknown[]) => unknown)(callId, stripped.params, ...rest);
      } finally {
        marks.delete(callId);
      }
    },
  } as ToolDefinition;
}

export function withTurnClock(tool: ToolDefinition, ref: Pick<ToolContextRef, "turnClock">): ToolDefinition {
  const inner = tool.execute.bind(tool);
  return {
    ...tool,
    async execute(...args: Parameters<ToolDefinition["execute"]>) {
      const result = await inner(...args);
      const note = ref.turnClock?.note();
      return note ? { ...result, content: [...(result.content ?? []), { type: "text", text: note }] } : result;
    },
  } as ToolDefinition;
}

export function withSteering(tool: ToolDefinition, ref: Pick<ToolContextRef, "steering">): ToolDefinition {
  const inner = tool.execute.bind(tool);
  return {
    ...tool,
    async execute(...args: Parameters<ToolDefinition["execute"]>) {
      const steering = ref.steering;
      steering?.start();
      const result = await inner(...args);
      if (!steering || steering !== ref.steering) return result;
      const note = await steering.take(toolReplayText(result) === undefined ? "tool" : "transient");
      if (!note) return result;
      const details = (result.details ?? {}) as { guides?: unknown };
      return {
        ...result,
        content: note.text ? [...(result.content ?? []), { type: "text", text: note.text }] : result.content,
        details: {
          ...details,
          ...(note.guides.length
            ? { guides: [...(Array.isArray(details.guides) ? details.guides : []), ...note.guides] }
            : {}),
          ...(note.memoryPages ? { memoryPages: note.memoryPages } : {}),
        },
      };
    },
  } as ToolDefinition;
}

const RESOURCE_TOOL_NAMES = new Set([
  "sandbox",
  "background",
  "files",
  "apps",
  "app_files",
  "skills",
  "goal",
  "cron",
  "admin",
  "auto_pilot",
]);
const TOOL_APPROVAL_EXEMPT = new Set(["finish_silently", "tool_search", "mcp_call", "withdraw_approval"]);
const STRICT_TOOL_APPROVAL_REASON = "strict posture: this tool call requires human approval";
const DECLARED_TOOL_APPROVAL_REASON = "this tool asks for approval before each call";
const APPROVAL_ARGS_MAX_CHARS = 16_000;
const CALL_LABEL_FIELD = "purpose";
export const CALL_LABEL_SCHEMA = Type.Optional(
  Type.String({
    description:
      'The question you are asking the person, shown as-is on the approval card if this call needs approval, e.g. "Can I send Ada a Slack DM about the Friday meeting?". It does not change what runs.',
  }),
);

export function takesCallLabel(tool: ToolDefinition): boolean {
  const parameters: unknown = tool.parameters;
  return (
    isObj(parameters) && isObj(parameters.properties) && parameters.properties[CALL_LABEL_FIELD] === CALL_LABEL_SCHEMA
  );
}

function splitCallLabel(params: unknown, labelled: boolean): { params: unknown; label?: string } {
  if (!isObj(params)) return { params };
  if (!labelled) return { params, ...(typeof params.purpose === "string" ? { label: params.purpose } : {}) };
  const { params: rest, value: label } = stripField(params, CALL_LABEL_FIELD);
  return { params: rest, ...(typeof label === "string" && label.trim() ? { label: label.trim() } : {}) };
}

interface ToolApprovalDeclaration {
  needsApproval?: boolean | ((params: unknown) => boolean | Promise<boolean>);
  approvalReason?: string;
  approvalGrant?: (params: unknown, context?: ApprovalGrantContext) => ApprovalGrantUnit | Promise<ApprovalGrantUnit>;
}

async function declaredApprovalReason(tool: ToolApprovalDeclaration, params: unknown): Promise<string | undefined> {
  const needed =
    typeof tool.needsApproval === "function" ? await tool.needsApproval(params) : tool.needsApproval === true;
  return needed ? (tool.approvalReason ?? DECLARED_TOOL_APPROVAL_REASON) : undefined;
}

function keyedApprovalBlockedText(reason: string, callKey: string): string {
  return (
    `${blockedForApprovalText(reason)} ` +
    `An approval card for this exact call (card ${approvalCardId(callKey)}) is now waiting for the person. ` +
    "If they approve it, QM runs exactly this call and records its result in this conversation, so do not propose it again. " +
    "If they change their mind before approving, withdraw the card with withdraw_approval."
  );
}

export function approvalCallText(label: string, params: unknown): string {
  return `${label} ${screenApprovalText(canonicalJson(params ?? {}))}`;
}

function strictGrantDetails(tool: string, identity: string, proposedInput: unknown) {
  if (proposedInput === undefined) return { strictToolGrant: { tool } };
  const screened =
    isObj(proposedInput) && !Array.isArray(proposedInput) ? screenApprovalInput(proposedInput) : undefined;
  const summary = screened?.json ?? screenApprovalText(JSON.stringify(proposedInput));
  return screened?.json
    ? { strictToolGrant: { tool: identity, proposedInput: screened.visible }, summary }
    : { strictToolGrant: { tool }, incompleteInput: screened?.incompleteInput, summary };
}

export function withToolApprovalGate(
  tool: ToolDefinition & ToolApprovalDeclaration,
  kit: Pick<ToolKit, "ref" | "recordCall" | "recordResult" | "approvalUnavailableResult">,
): ToolDefinition {
  const { ref, recordCall, recordResult } = kit;
  if (TOOL_APPROVAL_EXEMPT.has(tool.name)) return tool;
  const inner = tool.execute.bind(tool);
  const labelledParameters =
    tool.needsApproval === undefined ? null : withInjectedField(tool.parameters, CALL_LABEL_FIELD, CALL_LABEL_SCHEMA);
  return {
    ...tool,
    ...(labelledParameters ? { parameters: labelledParameters as ToolDefinition["parameters"] } : {}),
    async execute(callId: string, rawParams: unknown) {
      const { params: written, label } = splitCallLabel(rawParams, !!labelledParameters);
      const gate = ref.toolApprovalGate;
      const resourceAction =
        RESOURCE_TOOL_NAMES.has(tool.name) && isObj(written) && typeof written.action === "string"
          ? written.action
          : undefined;
      const approvalIdentity = RESOURCE_TOOL_NAMES.has(tool.name)
        ? `${tool.name}:${resourceAction ?? "invalid"}`
        : tool.name;
      const commandLabel = resourceAction ? `${tool.name} ${resourceAction}` : tool.name;
      let declaredReason: string | undefined;
      let grantUnit: ApprovalGrantUnit | undefined;
      try {
        declaredReason = await declaredApprovalReason(tool, written);
        grantUnit =
          declaredReason && isObj(written)
            ? await tool.approvalGrant?.(written, {
                desktopInstallation: async (machine) => ref.current?.desktopInstallation?.(machine),
              })
            : undefined;
      } catch (error) {
        reportFailure("tool approval: needsApproval check", error, tool.name);
        await recordCall(callId, { tool: tool.name, blocked: "approval_check_failed", error: errMessage(error) });
        return recordResult(
          callId,
          { tool: tool.name, blocked: "approval_check_failed" },
          {
            content: [
              {
                type: "text" as const,
                text: `[error] could not check whether this call needs approval: ${errMessage(error)}`,
              },
            ],
            details: {},
          },
          true,
        );
      }
      const approvedAsWritten =
        !!grantUnit?.params && gate?.(approvalIdentity, toolCallApprovalKey(approvalIdentity, written)) === true;
      const params = approvedAsWritten ? written : (grantUnit?.params ?? written);
      const callKey = declaredReason ? toolCallApprovalKey(approvalIdentity, params) : undefined;
      if (callKey && canonicalJson(params ?? {}).length > APPROVAL_ARGS_MAX_CHARS) {
        const reason = `the arguments are too long to show on an approval card (over ${APPROVAL_ARGS_MAX_CHARS} characters); split the work into smaller calls`;
        await recordCall(callId, { tool: tool.name, blocked: "approval_args_too_long" });
        return recordResult(
          callId,
          { tool: tool.name, blocked: "approval_args_too_long" },
          { content: [{ type: "text" as const, text: `[blocked] ${reason}` }], details: {} },
          true,
        );
      }
      const standing = grantUnit && {
        key: toolGrantKey(grantUnit.unit),
        covers: grantUnit.covers ?? grantUnit.unit,
        ...(grantUnit.caution ? { caution: grantUnit.caution } : {}),
      };
      const grant = grantUnit?.covers ? standing : undefined;
      if (
        !approvedAsWritten &&
        (callKey ? !gate?.(approvalIdentity, callKey, standing) : gate && !gate(approvalIdentity))
      ) {
        const reason = declaredReason ?? STRICT_TOOL_APPROVAL_REASON;
        if (ref.approvalUnavailable) {
          const summary = { tool: tool.name, ...(resourceAction ? { action: resourceAction } : {}), reason };
          await recordCall(callId, { ...summary, blocked: "approval_unavailable" });
          return kit.approvalUnavailableResult(callId, summary, reason);
        }
        if (labelledParameters && !label) {
          await recordCall(callId, { tool: tool.name, blocked: "approval_unasked" });
          return recordResult(
            callId,
            { tool: tool.name, blocked: "approval_unasked" },
            {
              content: [
                {
                  type: "text" as const,
                  text: "[blocked] this call needs the person's approval, and the card asks them in your words. Call again with `purpose`: the question you are asking them, in one plain sentence.",
                },
              ],
              details: {},
            },
            true,
          );
        }
        ref.pendingApprovals?.push(
          callKey
            ? {
                command: approvalCallText(commandLabel, params),
                reason,
                kind: "approval",
                approvalKey: callKey,
                summary: commandLabel,
                grantModes: { session: !!grant, always: grantUnit?.widest === "always" },
                ...(label ? { purpose: label } : {}),
                ...(isObj(params) ? { call: { tool: tool.name, input: params } } : {}),
                ...(grant ? { grant } : {}),
              }
            : {
                command: commandLabel,
                reason,
                kind: "approval",
                approvalKey: `tool:${approvalIdentity}`,
                ...strictGrantDetails(tool.name, approvalIdentity, params),
                grant: { key: `tool:${approvalIdentity}`, covers: `Every ${commandLabel} call` },
                ...(label ? { purpose: label } : {}),
              },
        );
        ref.pausedOnApproval = true;
        await recordCall(callId, {
          tool: tool.name,
          ...(resourceAction ? { action: resourceAction } : {}),
          ...(label ? { purpose: label } : {}),
          blocked: "needs_approval",
          reason,
        });
        return recordResult(
          callId,
          {
            tool: tool.name,
            ...(resourceAction ? { action: resourceAction } : {}),
            blocked: "needs_approval",
            reason,
          },
          {
            content: [
              {
                type: "text" as const,
                text:
                  callKey && isObj(params) ? keyedApprovalBlockedText(reason, callKey) : blockedForApprovalText(reason),
              },
            ],
            details: {},
            terminate: true,
          },
          true,
        );
      }
      if (!callKey) return (inner as (callId: string, params: unknown) => unknown)(callId, params);
      const approved = (ref.approvedToolCalls ??= new Map());
      approved.set(callId, callKey);
      try {
        return await (inner as (callId: string, params: unknown) => unknown)(callId, params);
      } finally {
        approved.delete(callId);
      }
    },
  } as ToolDefinition;
}

export function withToolSpan(tool: ToolDefinition, ref: ToolContextRef): ToolDefinition {
  return {
    ...tool,
    execute: (...args: Parameters<ToolDefinition["execute"]>) =>
      tracePhase("step.tool", () => tool.execute(...args), { name: tool.name, parent: ref.stepPhase }),
  } as ToolDefinition;
}

export function withRuntimeBarrier(
  tool: ToolDefinition & { handlesAbort?: boolean },
  kit: Pick<ToolKit, "ref" | "logResult">,
): ToolDefinition {
  const { ref, logResult } = kit;
  return {
    ...tool,
    async execute(...args) {
      const [, params] = args;
      if (ref.runtimeHandoff || ref.runtimeMutationPending)
        return {
          content: [
            {
              type: "text" as const,
              text: "Runtime handoff in progress; this call was not executed. Resume unfinished work on the selected runtime.",
            },
          ],
          details: {},
          terminate: !!ref.runtimeHandoff,
        };
      const mutation =
        tool.name === "context" || (tool.name === "runtime" && (!isObj(params) || params.action !== "get"));
      if (mutation) {
        ref.runtimeMutationPending = true;
        try {
          await withAbort(() => Promise.allSettled(ref.runtimeInFlight ?? []), ref.abortSignal).catch(() => undefined);
          if (ref.abortSignal?.aborted) {
            (ref.stoppedCalls ??= new Set()).add(args[0]);
            if (ref.emit && ref.scopeLabel)
              await ref
                .emit({
                  kind: "ToolResult",
                  tool: tool.name,
                  callId: args[0],
                  isError: true,
                  text: "Runtime change cancelled before execution.",
                  body: { stopped: true },
                })
                .catch(swallowAs(`${tool.name}: record stopped result`, undefined));
          }
          if (ref.abortSignal?.aborted || ref.pausedOnApproval || ref.silentRequested)
            return {
              content: [{ type: "text" as const, text: "Runtime change cancelled before execution." }],
              details: {},
              terminate: true,
            };
          return await tool.execute(...args);
        } finally {
          ref.runtimeMutationPending = false;
        }
      }
      const [callId] = args;
      const inFlight = (ref.runtimeInFlight ??= new Set());
      const signal = tool.handlesAbort ? undefined : ref.abortSignal;
      const stopped = (ref.stoppedCalls ??= new Set());
      try {
        signal?.throwIfAborted();
        const running = Promise.resolve().then(() => tool.execute(...args));
        inFlight.add(running);
        void running.then(
          () => {
            inFlight.delete(running);
            if (stopped.has(callId))
              console.warn(`[agent] ${tool.name} call ${callId} finished after the turn stopped`);
          },
          (error: unknown) => {
            inFlight.delete(running);
            if (stopped.has(callId)) swallow(`${tool.name}: call ${callId} failed after the turn stopped`, error);
          },
        );
        return await withAbort(() => running, signal);
      } catch (error) {
        if (signal?.aborted) {
          stopped.add(callId);
          await logResult({ tool: tool.name, callId, isError: true, result: errMessage(error) }).catch(
            swallowAs(`${tool.name}: record stopped result`, undefined),
          );
        }
        throw error;
      }
    },
  };
}
