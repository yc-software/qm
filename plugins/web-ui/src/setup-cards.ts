import { activityItems, type RunActivityEntry } from "./items.ts";
import { slurpConfirmedIds, type SlurpItem } from "../../chassis/src/slurp.ts";

export interface SetupCard {
  kind: "apps" | "add_to_slack" | "link_slack" | "slurp";
  toolkit: string;
  callId: string;
  slurp?: { items: SlurpItem[]; seq: number };
}

const KINDS = new Set<string>(["apps", "add_to_slack", "link_slack", "slurp"]);

export function setupCardsIn(activity: readonly RunActivityEntry[] | undefined): SetupCard[] {
  const cards: SetupCard[] = [];
  for (const item of activityItems(activity ?? [])) {
    const display = item.body.display as { kind?: unknown; toolkit?: unknown; items?: SlurpItem[] } | undefined;
    if (item.kind !== "ToolResult" || item.tool !== "card" || item.isError === true || !item.callId) continue;
    if (typeof display?.kind !== "string" || !KINDS.has(display.kind)) continue;
    if (cards.some((card) => card.callId === item.callId)) continue;
    const slurp = display.kind === "slurp";
    if (slurp && !display.items?.length) continue;
    cards.push({
      kind: display.kind as SetupCard["kind"],
      toolkit: typeof display.toolkit === "string" ? display.toolkit : "",
      callId: item.callId,
      ...(slurp ? { slurp: { items: display.items!, seq: item.seq } } : {}),
    });
  }
  return cards;
}

export function slurpChoice<Said>(
  { items, seq }: NonNullable<SetupCard["slurp"]>,
  said: readonly Said[],
  text: (message: Said) => string,
): { chosen: string[]; latest: boolean } | undefined {
  const after = said.filter((message) => ((message as { entrySeq?: number }).entrySeq ?? Infinity) > seq);
  for (const [at, message] of after.entries()) {
    const chosen = slurpConfirmedIds(text(message), items);
    if (chosen) return { chosen, latest: at === after.length - 1 };
  }
  return undefined;
}
