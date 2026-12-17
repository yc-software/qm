import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { draftRecipient } from "../../../plugins/chassis/src/draft-block.ts";
import { API_ACTION_TOOL } from "../../api/contract.ts";
import { PREPARE_SEND_TOOL, withDraftText, type PreparedSend } from "../../core/draft-send.ts";
import type { ToolContext } from "../../tools/primitives.ts";
import { errMessage } from "../../util/errors.ts";
import { text, type ToolKit } from "./kit.ts";

interface PrepareSendParams {
  to: string;
  tool: string;
  server?: string;
  input: Record<string, unknown>;
  text_at: string[];
}

const API_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

async function checkedSend(
  tc: Pick<ToolContext, "mcpTools" | "mcpToolNeedsApproval">,
  params: PrepareSendParams,
): Promise<PreparedSend | string> {
  const to = draftRecipient(params.to);
  if (!to || to.includes("`")) return "to must name who or where the draft goes, without backticks.";
  const filled = withDraftText(params.input, params.text_at, "");
  if (!filled) return "text_at must be a path of keys to where the text goes in input, through objects only.";
  if (params.tool === API_ACTION_TOOL) {
    const { method, path } = params.input;
    if (typeof method !== "string" || !API_METHODS.has(method) || typeof path !== "string" || !path.startsWith("/v1/"))
      return "An api_request needs input.method (POST, PUT, PATCH or DELETE) and input.path starting with /v1/.";
    if (params.text_at[0] !== "body") return "For an api_request the text goes inside input.body.";
    return { to, tool: API_ACTION_TOOL, input: params.input, textAt: params.text_at };
  }
  const found = ((await tc.mcpTools()) ?? []).find((candidate) =>
    params.server === undefined
      ? candidate.name === params.tool
      : candidate.serverId === params.server && candidate.remoteName === params.tool,
  );
  if (!found) return `No connector tool is named "${params.tool}" here; use tool_search to find it, or api_request.`;
  if (found.readOnly) return `${found.name} only reads, so it can't send a draft.`;
  if (await tc.mcpToolNeedsApproval(found.name, filled))
    return `${found.name} asks for approval before each call, so it can't be prepared. Write the draft without it; when the person asks you to send it, call the tool and they get the approval card.`;
  return { to, tool: found.name, input: params.input, textAt: params.text_at };
}

export function prepareSendTool(kit: ToolKit) {
  const { ref, recordCall, recordResult } = kit;
  return defineTool({
    name: PREPARE_SEND_TOOL,
    label: "Prepare send",
    description:
      "Give a draft in this turn's reply a Send button. Describe the call that would send it, leaving the text out. " +
      "Then write the draft in a fenced block tagged `draft to <to>`, with the same `to`. " +
      "When the person presses Send, QM makes the call with the card's text as they left it, with no turn of yours; the call and its result appear in your history as send_draft.",
    parameters: Type.Object({
      to: Type.String({ minLength: 1, description: "Who or where it goes, as the card should read: Ada on Slack." }),
      tool: Type.String({
        minLength: 1,
        description: "A connector tool's name, or api_request for a call to this API.",
      }),
      server: Type.Optional(Type.String({ minLength: 1, description: "The connector tool's server id." })),
      input: Type.Object(
        {},
        {
          additionalProperties: true,
          description: "The call's input without the text. For api_request: method, path and body.",
        },
      ),
      text_at: Type.Array(Type.String({ minLength: 1 }), {
        minItems: 1,
        description: 'Where the text goes in input, as a path of keys: ["body", "text"].',
      }),
    }),
    async execute(callId, params: PrepareSendParams) {
      const { tool: target, ...rest } = params;
      await recordCall(callId, { tool: PREPARE_SEND_TOOL, target, ...rest });
      const tc = ref.current;
      let checked: PreparedSend | string;
      try {
        checked = tc ? await checkedSend(tc, params) : "Sends can't be prepared on this turn.";
      } catch (error) {
        checked = `Couldn't check the call (${errMessage(error)}).`;
      }
      if (typeof checked === "string")
        return recordResult(callId, { tool: PREPARE_SEND_TOOL }, text(`[error] ${checked}`), true);
      return recordResult(
        callId,
        { tool: PREPARE_SEND_TOOL, prepared: checked },
        text(`Prepared. Tag the draft's fenced block \`draft to ${checked.to}\`; its card gets a Send button.`),
      );
    },
  });
}
