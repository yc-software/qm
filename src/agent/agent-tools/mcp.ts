import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { deferredMcpTools, mcpToolDescription, searchMcpTools, visibleMcpTools } from "../deferred-tools.ts";
import { errMessage } from "../../util/errors.ts";
import { isObj } from "../../util/objects.ts";
import { calledTool, type McpToolDescriptor } from "../../mcp/mcp-tool-service.ts";
import { BATCH_APPROVALS_GUIDANCE, text, type ToolKit } from "./kit.ts";
import { CALL_LABEL_SCHEMA, takesCallLabel, withToolApprovalGate } from "./wrappers.ts";
import { replayText } from "../replay.ts";

export function mcpTools(kit: ToolKit, nativeNames: Set<string>) {
  const { ref, opts, recordCall, recordResult, recordExternalResult } = kit;
  const candidate = (d: McpToolDescriptor) => ({
    ...defineTool({
      name: d.name,
      label: d.name,
      description: mcpToolDescription(d),
      parameters: (d.inputSchema ?? { type: "object", properties: {} }) as never,
      async execute(callId, params) {
        const tc = ref.current;
        if (!tc) return text("[error] no active tool context");
        await recordCall(callId, { tool: d.name, mcpServer: d.serverId, args: params });
        try {
          const args = (params ?? {}) as Record<string, unknown>;
          const out = d.brain
            ? await tc.lookupBrain(d.brain, d.remoteName, args, ref.abortSignal, d.shared)
            : await tc.callMcpTool(d.name, args, ref.approvedToolCalls?.get(callId), () => (stale = true));
          return recordExternalResult(
            callId,
            { tool: d.name, mcpServer: d.serverId },
            {
              ...text(out || "[empty result]"),
              ...(d.shared ? { [replayText]: "[room brain lookup result not retained]" } : {}),
            },
            `mcp server ${d.serverId}`,
          );
        } catch (error) {
          return recordResult(
            callId,
            { tool: d.name, mcpServer: d.serverId, failed: true },
            {
              ...text(`[error] ${errMessage(error)}`),
              ...(d.shared ? { [replayText]: "[error] room brain lookup failed; its answer was not retained" } : {}),
            },
            true,
          );
        }
      },
    }),
    needsApproval: d.catalog
      ? async (params: unknown) => {
          const tc = ref.current;
          if (!tc) return true;
          return tc.mcpToolNeedsApproval(d.name, (isObj(params) ? params : {}) as Record<string, unknown>);
        }
      : d.needsApproval === true,
    approvalGrant: (params: unknown) => {
      const tool = calledTool(d, (isObj(params) ? params : {}) as Record<string, unknown>);
      return { unit: `mcp:${d.serverId}/${tool}`, covers: `${d.serverName} / ${tool}`, widest: "always" as const };
    },
  });
  const toolSearch = defineTool({
    name: "tool_search",
    label: "tool_search",
    description:
      "Find connector tools by keyword. Returns each match's name, description and input schema; an empty query or * lists every tool.",
    parameters: Type.Object({
      query: Type.String({ description: "Words to match against tool names and descriptions." }),
    }),
    async execute(callId, params) {
      await recordCall(callId, { tool: "tool_search", query: params.query });
      const { searchable } = await latest();
      return recordResult(callId, { tool: "tool_search" }, text(searchMcpTools(searchable, params.query)));
    },
  });
  const mcpCall = defineTool({
    name: "mcp_call",
    label: "mcp_call",
    description: `Run a connector tool listed under ## Connectors or found with tool_search. ${BATCH_APPROVALS_GUIDANCE}`,
    parameters: Type.Object({
      server: Type.Optional(Type.String({ description: "Server id, as shown in brackets or by tool_search." })),
      tool: Type.String({ description: "Tool name on that server." }),
      args: Type.Optional(
        Type.Object({}, { additionalProperties: true, description: "Arguments matching that tool's input schema." }),
      ),
      purpose: CALL_LABEL_SCHEMA,
    }),
    async execute(callId, params, ...rest) {
      const find = ({ callable, byServer }: ConnectorIndex) =>
        params.server === undefined ? callable.get(params.tool) : byServer.get(params.server)?.get(params.tool);
      const target = find(connectors) ?? find(await latest());
      const args = params.args ?? {};
      if (target)
        return target.execute(
          callId,
          params.purpose && takesCallLabel(target) ? { ...args, purpose: params.purpose } : args,
          ...rest,
        );
      const named = params.server === undefined ? `"${params.tool}"` : `"${params.tool}" on server "${params.server}"`;
      await recordCall(callId, {
        tool: "mcp_call",
        server: params.server,
        target: params.tool,
        args: params.args,
      });
      return recordResult(
        callId,
        { tool: "mcp_call", failed: true },
        text(`[error] unknown tool ${named}; use tool_search to find connector tools.`),
        true,
      );
    },
  });

  const deferredNames = new Set(deferredMcpTools(opts?.mcpTools, opts?.readOnly).map((d) => d.name));
  const inlineTools = visibleMcpTools(opts?.mcpTools, opts?.readOnly)
    .map(candidate)
    .filter((t) => {
      if (deferredNames.has(t.name)) return false;
      if (!nativeNames.has(t.name)) return true;
      console.warn(`[mcp] ${t.name} is hidden because a built-in tool has the same name`);
      return false;
    });
  const inline = new Set(inlineTools.map((t) => t.name));
  const index = (defs: McpToolDescriptor[] | undefined) => {
    const searchable = deferredMcpTools(defs, opts?.readOnly);
    const deferred = new Set(searchable.map((d) => d.name));
    const callable = new Map(
      visibleMcpTools(defs, opts?.readOnly)
        .map(candidate)
        .filter((t) => deferred.has(t.name) || inline.has(t.name))
        .map((t) => [t.name, withToolApprovalGate(t, kit)]),
    );
    const byServer = new Map<string, Map<string, ToolDefinition>>();
    for (const d of searchable)
      byServer.set(d.serverId, (byServer.get(d.serverId) ?? new Map()).set(d.remoteName, callable.get(d.name)!));
    return { searchable, callable, byServer };
  };
  type ConnectorIndex = ReturnType<typeof index>;
  let connectors = index(opts?.mcpTools);
  let stale = false;
  let relisting: Promise<ConnectorIndex> | undefined;
  const latest = (): Promise<ConnectorIndex> => {
    if (stale && !relisting) {
      stale = false;
      relisting = (async () => index((await ref.current?.mcpTools()) ?? opts?.mcpTools))()
        .then(
          (next) => (connectors = next),
          (error: unknown) => {
            stale = true;
            throw error;
          },
        )
        .finally(() => (relisting = undefined));
    }
    return relisting ?? Promise.resolve(connectors);
  };
  const connectorTools: ToolDefinition[] = connectors.searchable.length ? [toolSearch, mcpCall] : [];
  return { inline, inlineTools, connectorTools };
}
