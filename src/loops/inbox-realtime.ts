import type { LoopStore } from "./loop-store.ts";
import type { LoopItemLedger } from "./item-ledger.ts";
import { conversationChanged, type IngressEntry } from "./ingress.ts";
import type { ConversationEvent } from "./sources/adapter.ts";
import { sourceAdapter } from "./sources/index.ts";

export interface InboxRealtimeDeps {
  loops: Pick<LoopStore, "list">;
  items: Pick<LoopItemLedger, "byLoop">;
  enqueue: (loop: { id: string; owner: string }, entries: IngressEntry[]) => Promise<unknown>;
}

export function createInboxRealtime(deps: InboxRealtimeDeps): {
  onConversationEvent(event: ConversationEvent): Promise<void>;
} {
  const inboxLoops = async () =>
    (await deps.loops.list()).filter((loop) => loop.surface?.startsWith("inbox:") && loop.state !== "archived");

  return {
    async onConversationEvent(event) {
      if (!Number.isFinite(event.at)) return;
      const adapter = sourceAdapter(event.source);
      if (!adapter) return;
      for (const loop of await inboxLoops()) {
        const matched = (await deps.items.byLoop(loop.id)).filter(
          (item) => item.source === event.source && adapter.matchesEvent(item, event.conversationRef),
        );
        if (!matched.length) continue;
        await deps.enqueue(
          loop,
          matched.map((item) => conversationChanged(item, event.at)),
        );
      }
    },
  };
}
