import type { Api, Model } from "@earendil-works/pi-ai";
import {
  activityItems,
  EMPTY_COLUMNS,
  type Item,
  type ItemColumns,
  type ItemKind,
  type RunActivityEntry,
} from "../src/items.ts";

type ItemFields = Partial<ItemColumns> & { seq?: number; createdAt?: number; sessionId?: string; truncated?: true };

export function item(kind: ItemKind, fields: ItemFields = {}): Item {
  return {
    kind,
    sessionId: "s1",
    seq: 0,
    createdAt: 0,
    ...EMPTY_COLUMNS,
    body: {},
    ...fields,
  } as Item;
}

export const MODEL = { id: "m", api: "anthropic", provider: "anthropic" } as unknown as Model<Api>;

export const kinds = (work: { activity: RunActivityEntry[] } | undefined) =>
  activityItems(work?.activity ?? []).map((a) => (a.variant ? `${a.kind}:${a.variant}` : a.kind));
