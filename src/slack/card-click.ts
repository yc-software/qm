import { swallowAs } from "../util/errors.ts";
import { updateSlackMessage } from "./messaging.ts";
import { parseInteractionBody, type SlackCard } from "./payloads.ts";

export interface ClickedCard {
  redraw(card: SlackCard): Promise<void>;
  working(status: string): Promise<void>;
  restore(): Promise<void>;
}

export function clickedCard(click: {
  body: unknown;
  client: any;
  respond?: (message: Record<string, unknown>) => Promise<unknown>;
}): ClickedCard | undefined {
  const { channel, messageTs, card } = parseInteractionBody(click.body);
  if (!channel || !messageTs) return undefined;
  const redraw = async (next: SlackCard): Promise<void> => {
    const replaced = await click
      .respond?.({ replace_original: true, unfurl_links: false, unfurl_media: false, ...next })
      .then(() => true)
      .catch(swallowAs("slack: card response url", false));
    if (!replaced) await updateSlackMessage(click.client, channel, messageTs, next.text, next.blocks);
  };
  const quietly = async (next: SlackCard | undefined): Promise<void> => {
    if (next) await redraw(next).catch(swallowAs("slack: card click feedback", undefined));
  };
  return {
    redraw,
    working: (status) =>
      quietly(
        card && {
          text: status,
          blocks: [
            ...card.blocks.filter((block) => block.type !== "actions"),
            { type: "context", elements: [{ type: "mrkdwn", text: status }] },
          ],
        },
      ),
    restore: () => quietly(card),
  };
}
