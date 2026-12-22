import type { Api, Model } from "@earendil-works/pi-ai";
import type { ItemColumns } from "../../chassis/src/session-items.ts";
import { activityItems, type Item, type ItemKind, type RunActivityEntry } from "../src/items.ts";

type ItemFields = Partial<ItemColumns> & { seq?: number; createdAt?: number; sessionId?: string; truncated?: true };

export function item(kind: ItemKind, fields: ItemFields = {}): Item {
  return {
    kind,
    sessionId: "s1",
    seq: 0,
    createdAt: 0,
    turnId: null,
    author: null,
    callId: null,
    elicitId: null,
    wakeCause: null,
    errorCode: null,
    text: null,
    tool: null,
    step: null,
    variant: null,
    isError: null,
    hidden: null,
    externalId: null,
    throughSeq: null,
    targetSeq: null,
    approved: null,
    blobSha: null,
    body: {},
    ...fields,
  } as Item;
}

export const MODEL = { id: "m", api: "anthropic", provider: "anthropic" } as unknown as Model<Api>;

export const kinds = (work: { activity: RunActivityEntry[] } | undefined) =>
  activityItems(work?.activity ?? []).map((a) => (a.variant ? `${a.kind}:${a.variant}` : a.kind));
