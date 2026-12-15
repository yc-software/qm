import type { ActorAssertion } from "../types.ts";
import { swallowAs } from "../util/errors.ts";
import type { Directory } from "./directory.ts";
import { updateSlackMessage } from "./messaging.ts";
import { parseBlockAction, parseInteractionBody } from "./payloads.ts";

export interface DecisionCard {
  actions: readonly [approve: string, decline: string];
  labels: readonly [approve: string, decline: string];
}

export function decisionCardMessage(
  card: DecisionCard,
  value: string,
  text: string,
): { text: string; blocks: Array<Record<string, unknown>> } {
  return {
    text,
    blocks: [
      { type: "section", text: { type: "plain_text", text: text.slice(0, 3000) } },
      {
        type: "actions",
        elements: card.actions.map((action_id, i) => ({
          type: "button",
          action_id,
          value,
          text: { type: "plain_text", text: card.labels[i] },
          style: i === 0 ? "primary" : "danger",
        })),
      },
    ],
  };
}

export function registerDecisionCard(
  app: { action(id: string, handler: (args: any) => Promise<void>): void },
  card: DecisionCard,
  deps: {
    directory: Directory;
    decide(value: string, actor: ActorAssertion, approve: boolean): Promise<string>;
    failure(error: unknown): string;
  },
): void {
  for (const id of card.actions)
    app.action(id, async ({ ack, body, action, client }) => {
      await ack();
      const parsed = parseBlockAction(action, card.actions);
      const { clickerId, channel, messageTs } = parseInteractionBody(body);
      if (!parsed || !clickerId || !channel || !messageTs) return;
      try {
        const actor = await deps.directory.classifyActor(client, clickerId);
        const text = await deps.decide(parsed.value, actor, parsed.actionId === card.actions[0]);
        await updateSlackMessage(client, channel, messageTs, text, [
          { type: "section", text: { type: "plain_text", text } },
        ]);
      } catch (error) {
        await client.chat
          .postEphemeral({ channel, user: clickerId, text: deps.failure(error) })
          .catch(swallowAs("slack: decision card failure notice", undefined));
      }
    });
}
