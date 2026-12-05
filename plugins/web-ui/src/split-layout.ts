export const splitTheme = {
  name: "qm",
  className: "dockview-theme-qm",
  gap: 6,
  dndOverlayMounting: "absolute",
  dndPanelOverlay: "group",
} as const;

export type DropEdge = "left" | "right" | "top" | "bottom" | "center";

export type SplitEdge = Exclude<DropEdge, "center">;

export type DropTarget = DropEdge | "tab";

export function edgeToDirection(edge: SplitEdge): "left" | "right" | "above" | "below" {
  if (edge === "top") return "above";
  if (edge === "bottom") return "below";
  return edge;
}

export const MAX_PANES = 16;

export function besideEdge(width: number, height: number, flipped = false): SplitEdge {
  return height > width === flipped ? "right" : "bottom";
}

export function layoutNeedsSessionList(layout: unknown): boolean {
  const panels = (layout as { panels?: unknown } | null)?.panels;
  if (!panels || typeof panels !== "object") return true;
  return Object.values(panels as Record<string, unknown>).some((panel) => {
    const params = (panel as { params?: unknown } | null)?.params as PaneSeedLike | undefined;
    return paneNeedsSessionList(params ?? {});
  });
}

interface PaneSeedLike {
  sessionId?: unknown;
  threadRef?: unknown;
}

function paneNeedsSessionList(p: PaneSeedLike): boolean {
  const hasSession = typeof p.sessionId === "string" && p.sessionId !== "";
  const hasThread = typeof p.threadRef === "string" && p.threadRef !== "";
  return !hasSession && hasThread;
}
