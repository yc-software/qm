import { html, nothing, render, type TemplateResult } from "lit";
import type { IDockviewGroupPanel, IDockviewPanel, IGroupHeaderProps, IHeaderActionsRenderer } from "dockview-core";
import { paneKindByKey } from "./pane-kinds";
import type { CoreSession } from "./core-bridge";
import {
  canvas,
  paneIsBlank,
  panelParams,
  paramsTitle,
  replacePane,
  revealExisting,
  sessionTarget,
  splitPane,
  splitState,
  tabIntoPane,
  type PaneTarget,
} from "./split-dock";
import { SplitLanding } from "./split-landing";
import { MAX_PANES, type DropEdge, type DropTarget } from "./split-layout";

const zoneHosts = new Map<string, HTMLElement>();
const stripDrops = new Set<StripDrop>();
let dragged: PaneTarget | null = null;
let landing: SplitLanding | null = null;

export function beginSessionDrag(s: CoreSession): void {
  if (s.id) beginPaneDrag(sessionTarget(s.id, s.threadRef));
}

export function beginPaneKindDrag(paramsKey: string, id: string): void {
  const kind = paneKindByKey(paramsKey);
  if (!kind) return;
  beginPaneDrag({
    params: { [kind.paramsKey]: id },
    existing: () => canvas.api?.panels.find((p) => panelParams(p)[kind.paramsKey] === id) ?? null,
  });
}

function beginPaneDrag(target: PaneTarget): void {
  dragged = target;
  if (splitState.active) refreshPaneDrag();
}

export function refreshPaneDrag(): void {
  if (!dragged) return;
  landing?.hide();
  canvas.host?.classList.add("pane-dragging");
  drawDropZones();
}

export function endPaneDrag(): void {
  landing?.hide();
  canvas.host?.classList.remove("pane-dragging");
  if (!dragged) return;
  dragged = null;
  if (splitState.active) drawDropZones();
}

export function disposePaneDrag(): void {
  landing?.dispose();
  landing = null;
  zoneHosts.clear();
  stripDrops.clear();
}

export function mountDropZones(paneId: string, host: HTMLElement): () => void {
  zoneHosts.set(paneId, host);
  render(paneZones(paneId), host);
  return () => zoneHosts.delete(paneId);
}

function drawDropZones(): void {
  for (const [paneId, host] of zoneHosts) render(paneZones(paneId), host);
  for (const strip of stripDrops) strip.draw();
}

function canAddPane(): boolean {
  return Boolean(dragged && !dragged.existing() && (canvas.api?.panels.length ?? 0) < MAX_PANES);
}

function land(paneId: string, target: DropTarget, verb: string): void {
  const tile = canvas.api?.getPanel(paneId)?.group.element;
  if (!tile || !canvas.host || !dragged) return;
  landing ??= new SplitLanding(canvas.host);
  landing.show(tile, target, paramsTitle(dragged.params), verb);
}

function zone(edge: DropEdge, onOver: () => void, onDrop: (target: PaneTarget) => void): TemplateResult {
  const over = (e: DragEvent): void => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    onOver();
  };
  const drop = (e: DragEvent): void => {
    e.preventDefault();
    const target = dragged;
    endPaneDrag();
    if (target) onDrop(target);
  };
  return html`<div
    class="split-zone zone-${edge}"
    @dragover=${over}
    @dragleave=${() => landing?.leave()}
    @drop=${drop}
  ></div>`;
}

function centerZone(panel: IDockviewPanel): TemplateResult {
  const verb = paneIsBlank(panel) ? "opens here" : "replaces this chat";
  return zone(
    "center",
    () => land(panel.id, "center", verb),
    (target) => replacePane(panel.id, target),
  );
}

function paneZones(paneId: string): TemplateResult | typeof nothing {
  const panel = canvas.api?.getPanel(paneId);
  if (!dragged || !panel) return nothing;
  const showing = dragged.existing();
  if (showing)
    return zone(
      "center",
      () => land(showing.id, "center", "is already open"),
      (target) => revealExisting(target),
    );
  if (!canAddPane() || paneIsBlank(panel)) return centerZone(panel);
  return html`${centerZone(panel)}${(["left", "right", "top", "bottom"] as const).map((edge) =>
    zone(
      edge,
      () => land(paneId, edge, "opens here"),
      (target) => {
        if (!revealExisting(target)) splitPane(paneId, edge, target.params);
      },
    ),
  )}`;
}

export class StripDrop implements IHeaderActionsRenderer {
  readonly element: HTMLElement;
  private group: IDockviewGroupPanel | null = null;

  constructor() {
    this.element = document.createElement("div");
    this.element.className = "split-zones strip-zones";
  }

  init(props: IGroupHeaderProps): void {
    this.group = props.group;
    stripDrops.add(this);
    this.draw();
  }

  draw(): void {
    const anchor = this.group?.activePanel ?? this.group?.panels[0];
    render(anchor && canAddPane() ? this.zone(anchor) : nothing, this.element);
  }

  private zone(anchor: IDockviewPanel): TemplateResult {
    if (paneIsBlank(anchor)) return centerZone(anchor);
    return zone(
      "center",
      () => land(anchor.id, "tab", "opens as a tab"),
      (target) => {
        if (!revealExisting(target)) tabIntoPane(anchor.id, target.params);
      },
    );
  }

  dispose(): void {
    stripDrops.delete(this);
  }
}

document.addEventListener("mousemove", (e) => {
  if (e.buttons === 0) endPaneDrag();
});
window.addEventListener("dragend", endPaneDrag, true);
