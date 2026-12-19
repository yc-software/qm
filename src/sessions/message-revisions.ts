import type { SessionStore } from "./session-store.ts";
import { isoFromTs, speakerAttrs, xmlAttrEscape, xmlEscape } from "../util/message-tag.ts";
import { isHidden, isShownReply, type Item } from "./items.ts";

export interface MessageRevisionPayload {
  action: "edited" | "deleted";
  ts?: string;
  targetSeq?: number;
  replaces?: number;
  text?: string;
  name?: string;
  sourceRole?: "agent";
  sideChatId?: string;
  speakerId?: string;
}

export interface MessageVersion {
  seq: number;
  text: string;
  at: number;
}

export function messageRevision(
  e: Pick<Item, "kind" | "body"> & Partial<Pick<Item, "targetSeq">>,
): MessageRevisionPayload | null {
  if (e.kind !== "Retraction") return null;
  const p = e.body;
  if (p.action !== "edited" && p.action !== "deleted") return null;
  const targetSeq = e.targetSeq ?? null;
  if (targetSeq === null && (typeof p.ts !== "string" || !p.ts)) return null;
  return { ...(p as unknown as MessageRevisionPayload), ...(targetSeq !== null ? { targetSeq } : {}) };
}

function messageVersions(original: Item, edits: readonly Item[]): MessageVersion[] {
  const versions = [{ seq: original.seq, text: original.text ?? "", at: original.createdAt }];
  for (const e of edits) {
    const revision = messageRevision(e);
    if (revision?.action === "edited" && revision.targetSeq === original.seq && revision.text)
      versions.push({ seq: e.seq, text: revision.text, at: e.createdAt });
  }
  return versions;
}

export function latestShownReply(items: readonly Item[]): string | undefined {
  const deleted = new Set(
    items.flatMap((item) => {
      const revision = messageRevision(item);
      return revision?.action === "deleted" && revision.targetSeq !== undefined ? [revision.targetSeq] : [];
    }),
  );
  const reply = items.findLast((item) => isShownReply(item) && !isHidden(item) && !deleted.has(item.seq));
  return reply && messageVersions(reply, items).at(-1)!.text;
}

export async function currentVersions(
  sessions: Pick<SessionStore, "getItems">,
  sessionId: string,
  originals: readonly Item[],
): Promise<Map<number, MessageVersion>> {
  const edits = await sessions.getItems(sessionId, { targetSeqs: originals.map((original) => original.seq) });
  return new Map(originals.map((original) => [original.seq, messageVersions(original, edits).at(-1)!]));
}

export function renderMessageRevision(p: MessageRevisionPayload): string {
  const speaker = speakerAttrs(p.name, p.sourceRole);
  const attrs = [
    ...(p.ts ? [`id="${xmlAttrEscape(p.ts)}"`] : []),
    ...(p.targetSeq !== undefined ? [`seq="${p.targetSeq}"`] : []),
    ...(p.sourceRole ? [`from="${p.sourceRole}"`] : []),
    ...(speaker.author ? [`author="${xmlAttrEscape(speaker.author)}"`] : []),
    ...(speaker.via ? [`via="${xmlAttrEscape(speaker.via)}"`] : []),
    ...(isoFromTs(p.ts) ? [`sent-at="${isoFromTs(p.ts)}"`] : []),
    ...(p.sideChatId ? [`side-chat="${xmlAttrEscape(p.sideChatId)}"`] : []),
  ].join(" ");
  return p.action === "deleted"
    ? `<message-deleted ${attrs}>the author deleted this message</message-deleted>`
    : `<message-edited ${attrs}>${xmlEscape(p.text ?? "")}</message-edited>`;
}
