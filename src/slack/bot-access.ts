import type { SlackCoreClient } from "../api/slack-core-client.ts";
import { errMessage, swallowAs } from "../util/errors.ts";
import type { Directory } from "./directory.ts";
import { updateSlackMessage } from "./messaging.ts";
import { parseBlockAction, parseInteractionBody } from "./payloads.ts";

export const REQUEST_BOT_ACCESS = "request_bot_access";

export function registerBotAccessAction(
  app: { action(pattern: string, handler: (args: any) => Promise<void>): void },
  { core, directory, personaId }: { core: SlackCoreClient; directory: Directory; personaId: string },
): void {
  app.action(REQUEST_BOT_ACCESS, async ({ ack, body, action, client }) => {
    await ack();
    const parsed = parseBlockAction(action, [REQUEST_BOT_ACCESS]);
    const { clickerId, channel, messageTs } = parseInteractionBody(body);
    if (!clickerId || !channel?.startsWith("D") || !messageTs || parsed?.value !== `${personaId}:${clickerId}`) return;
    try {
      const actor = await directory.classifyActor(client, clickerId);
      const text =
        (await core.personaAccess(personaId, actor, "request")) ?? "I can’t request access to this bot anymore.";
      await updateSlackMessage(client, channel, messageTs, text, [
        { type: "section", text: { type: "plain_text", text } },
      ]);
    } catch (error) {
      console.error("[slack] bot access request failed:", errMessage(error));
      await client.chat
        .postEphemeral({ channel, user: clickerId, text: "I couldn’t confirm that request. Try the button again." })
        .catch(swallowAs("slack: bot request failure", undefined));
    }
  });
}
