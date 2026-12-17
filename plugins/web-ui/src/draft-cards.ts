import { draftRecipient } from "../../chassis/src/draft-block.ts";
import { sendDraft } from "./core-bridge.ts";
import { api } from "./core-fetch.ts";
import type { DraftCard } from "./draft-card.ts";
import { activityItems, type RunActivityEntry } from "./items.ts";

export function preparedSendsIn(activity: readonly RunActivityEntry[] | undefined): string {
  return activityItems(activity ?? [])
    .flatMap((item) => {
      const to = (item.body.prepared as { to?: unknown } | undefined)?.to;
      const prepared = item.kind === "ToolResult" && item.tool === "prepare_send" && item.isError !== true;
      return prepared && typeof to === "string" ? [draftRecipient(to).toLowerCase()] : [];
    })
    .join("\n");
}

const tails = new WeakMap<DraftCard, Promise<void>>();

function inTurn(card: DraftCard, text: string, change: (base: string) => Promise<unknown>): Promise<void> {
  const tail = (tails.get(card) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      await change(card.saved);
      card.text = text;
    });
  tails.set(card, tail);
  return tail;
}

export function saveDraftEdit(sessionId: string, seq: number, card: DraftCard, text: string): Promise<void> {
  return inTurn(card, text, async (base) => {
    if (text === base) return;
    await api(`/api/sessions/${encodeURIComponent(sessionId)}/items/${seq}/draft`, {
      method: "POST",
      body: JSON.stringify({ index: card.index, base, text }),
    });
  });
}

export function sendDraftCard(threadRef: string, seq: number, card: DraftCard, text: string): Promise<void> {
  return inTurn(card, text, (base) => sendDraft(threadRef, { seq, index: card.index, base, text }));
}
