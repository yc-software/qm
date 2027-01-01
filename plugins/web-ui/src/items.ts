import {
  type ItemColumns,
  type ItemKind,
  type KindColumns,
  isNarration,
  isHidden,
  messageTs,
  stepMessage,
} from "../../chassis/src/session-items.ts";

export { isNarration, isHidden, messageTs, stepMessage, type ItemKind };

export type Item<K extends ItemKind = ItemKind> = {
  [P in K]: {
    kind: P;
    sessionId: string;
    seq: number;
    createdAt: number;
    truncated?: true;
    replacesSeq?: number;
  } & ItemColumns &
    KindColumns<P>;
}[K];

interface TextStartMarker {
  marker: "text_start";
  seq: number;
  createdAt: number;
  phase?: string;
  streamOffset?: number;
}

export type RunActivityEntry = { item: Item } | TextStartMarker;

export const isUserMessage = (item: Pick<Item, "kind">): boolean =>
  item.kind === "UserMessage" || item.kind === "SteeringMessage";

function replyCheckMark(item: Pick<Item, "kind" | "variant" | "body">, key: "retracted" | "prodded"): string | null {
  if (!isNarration(item)) return null;
  const reason = item.body[key];
  return typeof reason === "string" && reason.trim() ? reason.trim() : null;
}

export const retractedReason = (item: Pick<Item, "kind" | "variant" | "body">): string | null =>
  replyCheckMark(item, "retracted");

export const proddedReason = (item: Pick<Item, "kind" | "variant" | "body">): string | null =>
  replyCheckMark(item, "prodded");

export function reasoningStepKey(item: Pick<Item, "kind" | "step" | "body">): string | null {
  if (item.kind !== "Reasoning") return null;
  const id = stepMessage(item)?.id;
  return id === undefined || item.step === null ? null : `${String(id)}:${item.step}`;
}

export function activityItems(activity: readonly RunActivityEntry[]): Item[] {
  return activity.flatMap((entry) => ("item" in entry ? [entry.item] : []));
}

export function activitySeq(entry: RunActivityEntry): number {
  return "item" in entry ? entry.item.seq : entry.seq;
}

export function activityCreatedAt(entry: RunActivityEntry): number {
  return "item" in entry ? entry.item.createdAt : entry.createdAt;
}
