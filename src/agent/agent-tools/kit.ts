import { createHash } from "node:crypto";
import { MAX_OUTBOUND_FILES, type OutboundFile } from "../../core/attachments.ts";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { Check } from "typebox/value";
import { NeedsApproval } from "../../tools/primitives.ts";
import { isObj } from "../../util/objects.ts";
import { swallow } from "../../util/errors.ts";
import { APPROVAL_LIFETIME_MS } from "../../types.ts";
import type { ToolContextRef, AgentToolsOptions } from "../agent-tools.ts";

import { createRecorder } from "./record.ts";

export function blockedForApprovalText(reason: string): string {
  return `[blocked: needs human approval] ${reason}. If nobody answers the card within ${APPROVAL_LIFETIME_MS / 60_000} minutes, it expires and can no longer be approved.`;
}

export function text(s: string) {
  return { content: [{ type: "text" as const, text: s }], details: {} };
}

export const outsideWorkspace = (path: string): string =>
  `[not in the computer's workspace: ${path}; only workspace files can be read, so copy it there or name it relative to the workspace]`;

export const outboundFilesSchema = Type.Array(
  Type.Union([
    Type.String({ minLength: 1 }),
    Type.Object({ file_id: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
  ]),
  { maxItems: MAX_OUTBOUND_FILES, description: 'Workspace paths or {file_id: "stored Files ID"} objects.' },
);
export const outboundSandboxSchema = Type.Optional(
  Type.String({
    minLength: 1,
    description: "Sandbox for workspace paths.",
  }),
);
export const sandboxSelector = (description: string) => Type.Optional(Type.String({ minLength: 1, description }));

export function createToolKit(ref: ToolContextRef, opts?: AgentToolsOptions) {
  const recorder = createRecorder(ref);
  const { recordResult } = recorder;
  const approvalUnavailableResult = (callId: string, summary: Record<string, unknown>, reason: string) =>
    recordResult(
      callId,
      { ...summary, blocked: "approval_unavailable" },
      text(`[blocked: approval unavailable] ${reason}\n${ref.approvalUnavailable}`),
      true,
    );
  const blockOnApproval = (
    callId: string,
    e: NeedsApproval,
    purpose?: string,
    summary: Record<string, unknown> = { tool: "execute" },
  ) => {
    if (ref.approvalUnavailable)
      return approvalUnavailableResult(callId, { ...summary, reason: e.approvalReason }, e.approvalReason);
    ref.pendingApprovals?.push({
      command: e.command,
      reason: e.approvalReason,
      kind: e.kind,
      completeText: e.completeText,
      incompleteInput: e.incompleteInput,
      summary: e.summary,
      matched: e.matched,
      ...(purpose ? { purpose } : {}),
      ...(e.approvalKey ? { approvalKey: e.approvalKey } : {}),
      ...(e.grantModes ? { grantModes: e.grantModes } : {}),
      ...(e.grant ? { grant: e.grant } : {}),
    });
    ref.pausedOnApproval = true;
    return recordResult(
      callId,
      { ...summary, blocked: "needs_approval", reason: e.approvalReason },
      { ...text(blockedForApprovalText(e.approvalReason)), terminate: true },
      true,
    );
  };
  const unavailable = (callId: string, tool: string) =>
    recordResult(
      callId,
      { tool, error: "control_unavailable" },
      text(
        `[error] control-plane tools (crons, webhooks, standing instructions, sharing) aren't available on this turn.`,
      ),
      true,
    );
  const isUnavailable = (r: unknown): r is { ok: false; code: "control_unavailable" } =>
    isObj(r) && r.code === "control_unavailable";
  type Settled = { ok: true } | { ok: false; code: string; message: string };
  const settled = <R extends Settled, Out>(
    callId: string,
    tool: string,
    r: R,
    done: (r: Extract<R, { ok: true }>) => Out,
  ) => {
    if (r.ok) return done(r as Extract<R, { ok: true }>);
    const e = r as Extract<Settled, { ok: false }>;
    if (isUnavailable(e)) return unavailable(callId, tool);
    return recordResult(callId, { tool, error: e.code }, text(`[error] ${e.message}`), true);
  };
  function requiredSuffix(operation: ToolDefinition): string {
    const required = ((operation.parameters as { required?: string[] }).required ?? []).filter(
      (key) => key !== "action",
    );
    return required.length ? ` Requires ${required.join(", ")}.` : "";
  }
  function resourceTool(name: string, actions: Record<string, ToolDefinition>): ToolDefinition {
    const groups = [...new Set(Object.values(actions))].map((operation) => ({
      operation,
      actions: Object.keys(actions).filter((action) => actions[action] === operation),
    }));
    const variants = groups.map((group) => ({
      ...group.operation.parameters,
      ...Type.Object(
        {
          ...(group.operation.parameters as { properties: Record<string, TSchema> }).properties,
          action: Type.Union(group.actions.map((action) => Type.Literal(action))),
        },
        { additionalProperties: false },
      ),
    }));
    const properties: Record<string, TSchema> = {};
    for (const variant of variants) {
      for (const [key, schema] of Object.entries(variant.properties)) properties[key] = Type.Optional(schema);
    }
    properties.action = Type.Union(Object.keys(actions).map((action) => Type.Literal(action)));
    return defineTool({
      name,
      label: name,
      description: groups
        .map(({ actions, operation }) => `${actions.join("/")}: ${operation.description}${requiredSuffix(operation)}`)
        .join("\n\n"),
      parameters: Type.Object(properties, { additionalProperties: true }),
      async execute(callId, params, signal, onUpdate, ctx) {
        const index = groups.findIndex((group) => group.actions.includes(String(params.action)));
        if (index < 0 || !Check(variants[index]!, params)) {
          return recordResult(
            callId,
            { tool: name, action: params.action, error: "invalid_arguments" },
            text(
              `[error] Invalid arguments for ${name} action ${String(params.action)}. ${groups[index]?.operation.description ?? ""}`,
            ),
            true,
          );
        }
        try {
          return await actions[String(params.action)]!.execute(callId, params, signal, onUpdate, ctx);
        } catch (e) {
          if (e instanceof NeedsApproval) return blockOnApproval(callId, e, undefined, { tool: name });
          throw e;
        }
      },
    });
  }
  async function codingSkill(): Promise<{ text: string; ids: string[]; record: { guides?: string[] } }> {
    const none = { text: "", ids: [], record: {} };
    const tc = ref.current;
    if (ref.codingSkillShown || !tc) return none;
    ref.codingSkillShown = true;
    let content;
    try {
      ({ content } = await tc.skill("coding", ref.abortSignal ? { signal: ref.abortSignal } : {}));
    } catch (error) {
      swallow("load coding skill", error);
      return none;
    }
    if (!content) return none;
    const id = `skill coding sha256:${createHash("sha256").update(content).digest("hex").slice(0, 12)}`;
    if (ref.guideInContext?.(id)) return none;
    return {
      text: `\n\n[skill coding, loaded with the first computer call; follow it for coding work in this conversation]\n${content}`,
      ids: [id],
      record: { guides: [id] },
    };
  }
  const homes = new Map<string, Promise<string>>();
  function homeOf(sandboxId: string | undefined): Promise<string> {
    const key = sandboxId ?? "";
    const cached = homes.get(key);
    if (cached) return cached;
    const tc = ref.current;
    if (!tc) return Promise.reject(new Error("no active tool context"));
    const home = tc
      .execute('printf %s "$HOME"', {
        ...(sandboxId !== undefined ? { sandboxId } : {}),
        ...(ref.abortSignal ? { signal: ref.abortSignal } : {}),
      })
      .then((r) => {
        if (r.code !== 0) throw new Error(r.stderr.trim() || `exit ${r.code}${r.timedOut ? " (timed out)" : ""}`);
        return r.stdout;
      });
    homes.set(key, home);
    home.catch(() => homes.delete(key));
    return home;
  }
  async function homePath(path: string, sandboxId: string | undefined): Promise<string> {
    if (path !== "~" && !path.startsWith("~/")) return path;
    return `${await homeOf(sandboxId)}${path.slice(1)}`;
  }
  async function homeFiles<F extends OutboundFile[] | undefined>(files: F, sandboxId: string | undefined): Promise<F> {
    if (!files) return files;
    return (await Promise.all(files.map((f) => (typeof f === "string" ? homePath(f, sandboxId) : f)))) as F;
  }
  return {
    ref,
    opts,
    ...recorder,
    codingSkill,
    homePath,
    homeFiles,
    blockOnApproval,
    approvalUnavailableResult,
    unavailable,
    isUnavailable,
    settled,
    resourceTool,
  };
}

export type ToolKit = ReturnType<typeof createToolKit>;
