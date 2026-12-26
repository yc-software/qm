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

type TextPhase = "commentary" | "final_answer";

function textSignaturePhase(block: unknown): TextPhase | undefined {
  if (!block || typeof block !== "object") return undefined;
  const { textSignature } = block as { textSignature?: unknown };
  if (typeof textSignature !== "string" || !textSignature.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(textSignature) as { v?: unknown; id?: unknown; phase?: unknown };
    if (
      parsed.v === 1 &&
      typeof parsed.id === "string" &&
      (parsed.phase === "commentary" || parsed.phase === "final_answer")
    ) {
      return parsed.phase;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function itemTextPhase(item: Pick<Item, "body">): TextPhase | undefined {
  const explicit = item.body.phase;
  if (explicit === "commentary" || explicit === "final_answer") return explicit;
  return textSignaturePhase(item.body);
}

export function commentaryParts(item: Item): Item[] {
  if (!Array.isArray(item.body.parts)) return [];
  const wire = item.body.wire;
  return item.body.parts.flatMap((part) => {
    if (!part || typeof part !== "object") return [];
    const { type, text, index, textSignature } = part as Record<string, unknown>;
    if (type !== "text" || typeof text !== "string" || !text.trim() || textSignaturePhase(part) !== "commentary")
      return [];
    return [
      {
        ...item,
        variant: "narration" as const,
        step: typeof index === "number" ? index : item.step,
        text,
        body: {
          type: "text",
          ...(typeof textSignature === "string" ? { textSignature } : {}),
          ...(wire !== undefined ? { wire } : {}),
        },
      },
    ];
  });
}
