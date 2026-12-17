import { activityItems, type RunActivityEntry } from "./items.ts";
import { SLURP_GROUPS, type SlurpItem } from "../../chassis/src/slurp.ts";

export interface SetupCard {
  kind: "apps" | "add_to_slack" | "link_slack" | "slurp";
  toolkit: string;
  callId: string;
  items?: SlurpItem[];
}

const KINDS = new Set<string>(["apps", "add_to_slack", "link_slack", "slurp"]);

function slurpItems(value: unknown): SlurpItem[] {
  const groups: readonly string[] = SLURP_GROUPS;
  return (Array.isArray(value) ? (value as Array<Partial<SlurpItem> | null>) : []).flatMap((item) =>
    typeof item?.id === "string" && typeof item.label === "string" && groups.includes(item.group ?? "")
      ? [
          {
            id: item.id,
            group: item.group!,
            label: item.label,
            ...(typeof item.detail === "string" && item.detail ? { detail: item.detail } : {}),
          },
        ]
      : [],
  );
}

export function setupCardsIn(activity: readonly RunActivityEntry[] | undefined): SetupCard[] {
  const cards: SetupCard[] = [];
  for (const item of activityItems(activity ?? [])) {
    const display = item.body.display as { kind?: unknown; toolkit?: unknown; items?: unknown } | undefined;
    if (item.kind !== "ToolResult" || item.tool !== "card" || item.isError === true || !item.callId) continue;
    if (typeof display?.kind !== "string" || !KINDS.has(display.kind)) continue;
    if (cards.some((card) => card.callId === item.callId)) continue;
    const items = display.kind === "slurp" ? slurpItems(display.items) : undefined;
    if (items && !items.length) continue;
    cards.push({
      kind: display.kind as SetupCard["kind"],
      toolkit: typeof display.toolkit === "string" ? display.toolkit : "",
      callId: item.callId,
      ...(items ? { items } : {}),
    });
  }
  return cards;
}
