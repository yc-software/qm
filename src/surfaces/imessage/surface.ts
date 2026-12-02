import type { IMessageConfig } from "../../config.ts";
import type { DeliveryStore } from "../../delivery/delivery-store.ts";
import { refusedStatus, type Send } from "../../delivery/relay.ts";
import { reachEnqueue } from "../../reach/reach.ts";
import type { Surface } from "../contract.ts";
import { blueBubblesProvider } from "./bluebubbles.ts";
import { loopMessageProvider } from "./loopmessage.ts";
import { IMESSAGE, ProviderHttpError, parseImessageRef, type MessagingProvider } from "./provider.ts";
import { sendblueProvider } from "./sendblue.ts";

export function messagingProvider(config: IMessageConfig): MessagingProvider {
  switch (config.provider) {
    case "bluebubbles":
      return blueBubblesProvider({ url: config.url, password: config.apiKey });
    case "sendblue":
      return sendblueProvider(config);
    case "loopmessage":
      return loopMessageProvider(config);
  }
}

export function createIMessageSurface(deps: { deliveries: DeliveryStore }): Surface<null> {
  return {
    kind: IMESSAGE,
    label: "iMessage",
    capabilities: {
      mirrored: false,
      liveReplies: false,
      nativeActor: false,
      externalParticipants: false,
      textOnly: true,
    },
    promptHints: {
      mentionSyntax: "iMessage has no @-mentions; address people by name.",
      linkSyntax: "Write links as bare URLs. iMessage shows plain text, not Markdown.",
      autonomousStyle: "You're texting over iMessage: keep each message to a sentence or two unless asked for more.",
      conversationStyle:
        "- This is a one-to-one iMessage thread read on a phone: keep replies short plain text, with no Markdown, tables or headings.",
    },
    async post(ref, message, idempotencyKey) {
      await reachEnqueue({
        deliveries: deps.deliveries,
        destination: { type: IMESSAGE, target: ref.container },
        text: message.text,
        idempotencyKey,
        provenance: message.provenance,
      });
    },
    containerOf: (target) => target,
    principalFor: (user) => user.principal,
    mention: (user) => user.principal.displayName ?? user.id,
    native: () => null,
  };
}

export function imessageSender(provider: MessagingProvider): Send {
  return async (d) => {
    const to = parseImessageRef(d.destination.target);
    if (!to) return { refused: `${IMESSAGE}: unroutable target ${d.destination.target}` };
    const { react, delete: del, edit, pin } = d.destination;
    if (react || del || edit || pin) return { refused: `${IMESSAGE}: only new text messages are supported` };
    const text = d.text.trim();
    if (!text) return { refused: `${IMESSAGE}: only text messages are supported` };
    try {
      await provider.send(to, text, d.idempotencyKey);
    } catch (e) {
      if (e instanceof ProviderHttpError && refusedStatus(e.status)) return { refused: e.message };
      throw e;
    }
  };
}
