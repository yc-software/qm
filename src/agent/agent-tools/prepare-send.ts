import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { PREPARE_SEND_TOOL, draftRecipient, type PreparedSend } from "../../../plugins/chassis/src/draft-block.ts";
import { withDraftText } from "../../core/draft-send.ts";
import { text, type ToolKit } from "./kit.ts";

interface PrepareSendParams {
  to: string;
  method: string;
  path: string;
  body?: Record<string, unknown>;
  text_at: string[];
}

function checkedSend(params: PrepareSendParams): PreparedSend | string {
  const to = draftRecipient(params.to);
  if (!to || to.includes("`")) return "to must name who or where the draft goes, without backticks.";
  if (!params.path.startsWith("/v1/")) return "path must start with /v1/.";
  const body = params.body ?? {};
  if (!withDraftText(body, params.text_at, ""))
    return "text_at must be a path of keys to where the text goes in body, through objects only.";
  return { to, method: params.method, path: params.path, body, textAt: params.text_at };
}

export function prepareSendTool(kit: ToolKit) {
  const { recordCall, recordResult } = kit;
  return defineTool({
    name: PREPARE_SEND_TOOL,
    label: "Prepare send",
    description:
      "Call this before you reply whenever you draft a message you could send for the person through this API, such as a teammate's DM or a channel post (POST /v1/reach): its card then gets a Send button in the web and desktop apps, and without it they can only copy the text. The iOS app shows drafts without the button, so never tell the person it is there. " +
      "Describe the request, leaving the text out, then write the draft in a fenced block tagged `draft to <to>` with the same `to`. " +
      "When the person presses Send, QM makes the request with the card's text as they left it, with no turn of yours; the request and its result appear in your history as send_draft. " +
      "Nothing checks the request until then, so name people by email or id, never a bare first name. Each `to` holds one request: a different one under the same `to` leaves its cards without Send.",
    parameters: Type.Object({
      to: Type.String({ minLength: 1, description: "Who or where it goes, as the card should read: Ada on Slack." }),
      method: Type.Union([Type.Literal("POST"), Type.Literal("PUT"), Type.Literal("PATCH")]),
      path: Type.String({ minLength: 1, description: "The API path, starting with /v1/." }),
      body: Type.Optional(
        Type.Record(Type.String(), Type.Unknown(), { description: "The request body without the text." }),
      ),
      text_at: Type.Array(Type.String({ minLength: 1 }), {
        minItems: 1,
        description: 'Where the text goes in body, as a path of keys: ["text"].',
      }),
    }),
    async execute(callId, params: PrepareSendParams) {
      await recordCall(callId, { tool: PREPARE_SEND_TOOL, ...params });
      const checked = checkedSend(params);
      if (typeof checked === "string")
        return recordResult(callId, { tool: PREPARE_SEND_TOOL }, text(`[error] ${checked}`), true);
      return recordResult(
        callId,
        { tool: PREPARE_SEND_TOOL, prepared: checked },
        text(`Prepared. Tag the draft's fenced block \`draft to ${checked.to}\`.`),
      );
    },
  });
}
