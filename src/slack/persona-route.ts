import type { SlackCoreClient } from "../api/slack-core-client.ts";
import { personaSlackAccount, type Delivery } from "../types.ts";
import { openConversationFor, parseDeliveryTarget, swallowUnlessRateLimited } from "./delivery.ts";
import { dmThreadRef } from "./message-gating.ts";

export function createPersonaRoute(deps: {
  clientFor(accountId: string): any;
  core: Pick<SlackCoreClient, "conversationAccount" | "readSurfaceMessages">;
  personaApp(accountId: string): { ownBotId: string } | undefined;
  anyPersonaApp(): boolean;
  settled(deliveryId: string): boolean;
}): (d: Delivery) => Promise<Delivery> {
  const { clientFor, core } = deps;
  return async (d) => {
    const { account, identity, persona, type, target, threadTs, react, pin } = d.destination;
    if (account || identity || deps.settled(d.id)) return d;
    const via = (id: string | undefined, to = target): Delivery =>
      id && clientFor(id) ? { ...d, destination: { ...d.destination, target: to, account: { id } } } : d;
    const own = persona ? personaSlackAccount(persona.id) : undefined;
    if (type === "principal") return threadTs ? d : via(own);
    const { channel } = parseDeliveryTarget(target);
    const direct = channel.startsWith("D");
    const holder = deps.anyPersonaApp() ? await core.conversationAccount?.(channel) : undefined;
    const stays = holder && deps.personaApp(holder) ? via(holder) : d;
    const app = own && own !== holder ? clientFor(own) : undefined;
    const continues = d.provenance?.sourceThreadRef === dmThreadRef(channel);
    if (!own || !app || channel !== target || react || pin || continues) return stays;
    const rewritten = (d.destination.edit ?? d.destination.delete)?.messageTs;
    if (rewritten) {
      const [was] = (await core.readSurfaceMessages?.(channel, { timestamps: [rewritten], noFallback: true })) ?? [];
      return was?.botId && was.botId === deps.personaApp(own)?.ownBotId ? via(own) : stays;
    }
    const quiet = swallowUnlessRateLimited("slack: persona app reach");
    if (!direct) return (await app.conversations.info({ channel }).catch(quiet))?.channel?.is_member ? via(own) : stays;
    const held = await clientFor(holder ?? "default")
      ?.conversations.info({ channel })
      .catch(quiet);
    const dm = held?.channel?.user ? await openConversationFor(app, [held.channel.user]).catch(quiet) : undefined;
    return dm ? via(own, dm) : stays;
  };
}
