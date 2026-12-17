import { isObj } from "../util/objects.ts";
import { autoPilotTools } from "./agent-tools/auto-pilot.ts";
import type { DocumentInput } from "../core/documents.ts";
import type { TurnHandoff } from "./runtime-types.ts";
import { type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Config } from "../config.ts";
import type { ApprovalGrantOffer, ApprovedToolCallSpec, ClientToolDeclaration, ScopeId } from "../types.ts";
import type { Item, NewItem } from "../sessions/items.ts";
import type { ToolContext } from "../tools/primitives.ts";
import { type Phase } from "../../plugins/chassis/src/error-reporting.ts";
import type { McpToolDescriptor } from "../mcp/mcp-tool-service.ts";
import { type GoalGovernor, type GoalInbox, type GoalRecord } from "./goal.ts";
import { type ToolResultScreen, type ToolResultScreenInput } from "../security/security-posture.ts";
import { createToolKit } from "./agent-tools/kit.ts";
import { computerTools, validateSandboxTool } from "./agent-tools/computer.ts";
import { turnTools } from "./agent-tools/turn.ts";
import { cardTool } from "./agent-tools/card.ts";
import { workspaceTools } from "./agent-tools/workspace.ts";
import { codeTools } from "./agent-tools/code.ts";
import { appFileTools } from "./agent-tools/app-files.ts";
import { recallTools } from "./agent-tools/recall.ts";
import { sessionTools } from "./agent-tools/sessions.ts";
import { cronTools } from "./agent-tools/cron.ts";
import { controlPlaneTools } from "./agent-tools/control.ts";
import { surfaceTool } from "./agent-tools/surface.ts";
import { goalTools } from "./agent-tools/goal.ts";
import { pageClientTools } from "./agent-tools/client.ts";
import { mcpTools } from "./agent-tools/mcp.ts";
import {
  withRetrySafety,
  withRuntimeBarrier,
  withToolApprovalGate,
  withToolSpan,
  withSteering,
  withTurnClock,
} from "./agent-tools/wrappers.ts";
import type { SurfaceToolPrompt } from "../surfaces/registry.ts";
import type { TurnClock } from "./turn-wall-clock.ts";
import type { steeringCheckpoints } from "../decisions/steer.ts";
import type { ExecJob } from "../sandbox/exec-process-session.ts";

export interface ToolContextRef {
  documents?: DocumentInput[];
  documentsStubbed?: boolean;
  runtimeHandoff?: TurnHandoff;
  runtimeActorId?: string;
  runtimeMutationPending?: boolean;
  runtimeInFlight?: Set<Promise<unknown>>;
  current: ToolContext | null;
  pendingApprovals?: Array<{
    command: string;
    reason: string;
    kind?: "approval";
    matched?: string;
    purpose?: string;
    approvalKey?: string;
    summary?: string;
    grantModes?: { session: boolean; always: boolean };
    call?: ApprovedToolCallSpec;
    grant?: ApprovalGrantOffer;
  }>;
  pausedOnApproval?: boolean;
  approvalUnavailable?: string;
  emit?: (item: NewItem) => Promise<Item | undefined>;
  scopeLabel?: ScopeId;
  orgScopeId?: ScopeId;
  llmCapture?: Array<{
    envelope: unknown;
    truncated: boolean;
    transport?: { modelId?: string; headers?: Record<string, string> };
  }>;
  modelCalls?: number;
  stepPhase?: Phase;
  firstTokenPhase?: Phase;
  onModelRequest?: () => void;
  fast?: boolean;
  abortSignal?: AbortSignal;
  steered?: AbortSignal;
  shutdown?: AbortSignal;
  released?: AbortSignal;
  replyOptional?: boolean;
  silentRequested?: boolean;
  swarmHeld?: boolean;

  goal?: GoalRecord | null;
  saveGoal?: (goal: GoalRecord) => Promise<void>;
  goalOpenedThisTurn?: boolean;

  goalRound?: number;

  goalMeter?: import("./goal.ts").GrindMeter;
  goalInbox?: GoalInbox;
  modelHasPrices?: () => boolean;
  governGoal?: GoalGovernor;
  goalRecentWork?: () => string;
  screenToolResult?: (input: ToolResultScreenInput) => Promise<ToolResultScreen>;
  toolApprovalGate?: (tool: string, callKey?: string, grant?: ApprovalGrantOffer) => boolean;
  approvedToolCalls?: Map<string, string>;
  stoppedCalls?: Set<string>;
  jobs?: {
    attach(callId: string, input: unknown, job: ExecJob): Promise<{ content: Array<{ type: string; text?: string }> }>;
    saved(callId: string): void;
  };
  repoGuidesShown?: Set<string>;
  repoCheckpoints?: Set<string>;
  codingSkillShown?: boolean;
  guideInContext?: (id: string) => boolean;
  turnClock?: TurnClock;
  steering?: ReturnType<typeof steeringCheckpoints>;
}

export interface AgentToolsOptions {
  sessionTools?: boolean;
  execTimeoutMs?: number;
  execTimeoutCeilingMs?: number;
  backgroundJobTtlMs?: number;
  backgroundJobTtlMaxMs?: number;
  sandboxCapabilityTtlMs?: number;
  mcpTools?: McpToolDescriptor[];
  controlTools?: boolean;
  memorySizedBackends?: string[];
  sandboxImages?: string[];
  readOnly?: boolean;
  ephemeral?: boolean;
  botActor?: boolean;
  memoryNotebookOnly?: boolean;
  surfaceTools?: boolean;
  delegateWork?: boolean;
  surfaceName?: string;
  surfacePrompt?: SurfaceToolPrompt;
  clientTools?: readonly ClientToolDeclaration[];
}

export type CoreToolOptions = Omit<
  AgentToolsOptions,
  | "readOnly"
  | "ephemeral"
  | "botActor"
  | "memoryNotebookOnly"
  | "surfaceTools"
  | "surfaceName"
  | "surfacePrompt"
  | "delegateWork"
  | "clientTools"
>;

export function coreToolOptions(config: Config): CoreToolOptions {
  return {
    controlTools: Boolean(config.signingSecret && config.apiBaseUrl),
    execTimeoutMs: config.execTimeoutDefaultMs,
    execTimeoutCeilingMs: config.execTimeoutMaxMs,
    backgroundJobTtlMs: config.backgroundJobTtlMs,
    backgroundJobTtlMaxMs: config.backgroundJobTtlMaxMs,
    sandboxCapabilityTtlMs: config.sandboxCapabilityTtlMs,
  };
}

const READ_ONLY_TOOL_NAMES = new Set(["memory", "history", "finish_silently", "runtime", "sessions", "subagents"]);
const SCHEDULING_TOOL_NAMES = new Set(["cron", "webhook", "goal"]);

export function endedOnPurpose(ref: {
  runtimeHandoff?: unknown;
  silentRequested?: boolean;
  pausedOnApproval?: boolean;
  swarmHeld?: boolean;
}): boolean {
  return !!(ref.runtimeHandoff || ref.silentRequested || ref.pausedOnApproval || ref.swarmHeld);
}

export function pauseStampAfterToolCall(
  ref: Pick<ToolContextRef, "pausedOnApproval" | "silentRequested" | "runtimeHandoff" | "swarmHeld">,
): (info: unknown, signal?: unknown) => Promise<{ terminate?: boolean } | undefined> {
  return async () => (endedOnPurpose(ref) ? { terminate: true } : undefined);
}

const APP_EDIT_TOOL_NAMES = new Set(["app_files", "apps", "auto_pilot", "execute", "skills", "files", "history"]);
const EPHEMERAL_OMITTED_TOOLS = new Set([
  "apps",
  "app_files",
  "background",
  "subagents",
  "sessions",
  "sandbox",
  "cron",
  "webhook",
  "admin",
  "guidance",
  "goal",
]);

export function createAgentTools(ref: ToolContextRef, opts?: AgentToolsOptions): ToolDefinition[] {
  const controlTools = !!opts?.controlTools;
  const surfaceTools = !!opts?.surfaceTools;
  const delegateWork = opts?.delegateWork === true;
  const kit = createToolKit(ref, opts);
  const { retryMarks, resourceTool } = kit;
  const { execute, sandboxManagement, background } = computerTools(kit);
  const { discoverSkills, skill, saveSkill, editSkill, read, write, publish } = workspaceTools(kit);
  const { memory, history } = recallTools(kit);
  const { subagentTool, sessionTool } = sessionTools(kit);
  const { cron } = cronTools(kit);
  const { webhook, guidance, sharingTool, admin } = controlPlaneTools(kit);
  const { surface } = surfaceTool(kit);
  const { createGoal, getGoal, updateGoal } = goalTools(kit);
  const { clientTools } = pageClientTools(kit);
  const { attach, finishSilently, context, runtime, withdrawApproval, editSideChatSource } = turnTools(kit);
  const autoPilot = autoPilotTools(kit);

  const tools = [
    ...(!delegateWork ? [{ ...execute, handlesAbort: true }] : []),
    resourceTool("skills", {
      list: discoverSkills(false),
      search: discoverSkills(true),
      read: skill,
      ...(!opts?.ephemeral && controlTools && ref.current?.selfApi ? { save: saveSkill, edit: editSkill } : {}),
      ...(!opts?.ephemeral && controlTools ? { share: sharingTool("skill") } : {}),
    }),
    resourceTool("files", {
      read,
      ...(!opts?.ephemeral ? { write } : {}),
      ...(!opts?.ephemeral && controlTools ? { share: sharingTool("file") } : {}),
    }),
    resourceTool("apps", {
      publish,
      ...(controlTools ? { share: sharingTool("deploy") } : {}),
    }),
    ...(ref.current?.appFiles ? [resourceTool("app_files", appFileTools(kit))] : []),
    ...(!delegateWork ? [resourceTool("code", codeTools(kit))] : []),
    ...(ref.current?.autoPilot
      ? [
          {
            ...resourceTool("auto_pilot", { review: autoPilot.review, waive: autoPilot.waive }),
            needsApproval: (params: unknown) => isObj(params) && params.action === "waive",
            approvalReason: "only the person can waive a finding of QM's review",
          },
        ]
      : []),
    memory,
    history,
    ...(!delegateWork ? [background] : []),
    ...(opts?.sessionTools === false ? [] : [subagentTool, sessionTool]),
    sandboxManagement,
    ...(controlTools
      ? [
          resourceTool("cron", {
            ...Object.fromEntries(
              (cron.parameters.properties.action as { anyOf: Array<{ const: string }> }).anyOf.map(
                ({ const: action }) => [action, cron],
              ),
            ),
            share: sharingTool("cron"),
          }),
          webhook,
          admin,
        ]
      : []),
    ...(controlTools || surfaceTools ? [guidance] : []),
    ...(surfaceTools ? [surface] : [attach]),
    ...(opts?.surfaceName === "web" ? [cardTool(kit)] : []),
    finishSilently,
    withdrawApproval,
    ...(ref.current?.editSideChatSource ? [editSideChatSource] : []),
    { ...resourceTool("goal", { create: createGoal, get: getGoal, update: updateGoal }), handlesAbort: true },
    runtime,
    context,
    ...clientTools.map((tool) => ({ ...tool, handlesAbort: true })),
  ];
  const { inline, inlineTools, connectorTools } = mcpTools(kit, new Set(tools.map((t) => t.name)));
  tools.push(...inlineTools, ...connectorTools);
  const active = tools.filter(
    (t) =>
      (!ref.current?.appFiles || APP_EDIT_TOOL_NAMES.has(t.name)) &&
      (!opts?.ephemeral || !EPHEMERAL_OMITTED_TOOLS.has(t.name)) &&
      (opts?.readOnly
        ? READ_ONLY_TOOL_NAMES.has(t.name) || inline.has(t.name) || connectorTools.includes(t)
        : !(opts?.memoryNotebookOnly && SCHEDULING_TOOL_NAMES.has(t.name))),
  );
  const clientNames = new Set(clientTools.map((tool) => tool.name));
  return active.map((tool) => {
    const wrapped = withSteering(
      withTurnClock(
        withRuntimeBarrier(withToolSpan(withToolApprovalGate(validateSandboxTool(tool, kit), kit), ref), kit),
        ref,
      ),
      ref,
    );
    return clientNames.has(tool.name) ? wrapped : withRetrySafety(wrapped, retryMarks);
  });
}
