import { html, nothing, render, type TemplateResult } from "lit";
import {
  Archive,
  ArrowUpLeft,
  Box,
  Brain,
  Clock3,
  Columns2,
  Ellipsis,
  Files,
  KeyRound,
  Link,
  Maximize2,
  Minimize2,
  Rocket,
  Rows2,
  X,
  type IconNode,
} from "lucide";
import type {
  DockviewIDisposable,
  IDockviewPanel,
  IGroupHeaderProps,
  IHeaderActionsRenderer,
  ITabRenderer,
  TabPartInitParameters,
} from "dockview-core";
import { isMac } from "./composer-input";
import { contextsState } from "./contexts";
import type { CoreSession } from "./core-bridge";
import { fireAndForgetMark } from "./fire-and-forget";
import { icon } from "./icons";
import { onPaneHeaderExtrasChange, paneHeaderExtra, paneHeaderExtraKey } from "./pane-header-extras";
import { paneKindEntry } from "./pane-kinds";
import { personaName, sessionPersonaChip } from "./personas";
import { scopeToolCount, setScopedSession, type SessionTool } from "./session-scope";
import { openSessionShare } from "./session-share";
import { archiveSessionById, backgroundIcons, openSession, sessionsState, sessionTitle, workingMark } from "./sessions";
import { switchView, syncDocumentTitle, syncUrlFromState } from "./shell";
import { appState } from "./shell-state";
import {
  besideOf,
  canvas,
  closePanels,
  focusPane,
  paneAwaitsInput,
  paneBackground,
  paneCrumb,
  paneIsWorking,
  paneScopeId,
  paneSession,
  paneTitle,
  panelParams,
  splitPane,
  splitState,
} from "./split-dock";
import { besideEdge } from "./split-layout";
import { tip } from "./tooltip";

const paneTabs = new Set<PaneTab>();
const paneActions = new Set<PaneActions>();
let headerSignature = "";

const PANE_TOOLS: { tool: SessionTool; glyph: IconNode; label: string }[] = [
  { tool: "crons", glyph: Clock3, label: "Crons" },
  { tool: "apps", glyph: Rocket, label: "Apps" },
  { tool: "files", glyph: Files, label: "Files" },
  { tool: "skills", glyph: Box, label: "Skills" },
  { tool: "memory", glyph: Brain, label: "Memory" },
  { tool: "keychain", glyph: KeyRound, label: "Your keychain" },
];

interface PaneAction {
  label: string;
  glyph: IconNode;
  count?: number | null;
  run(): void;
}

function openPaneTool(panel: IDockviewPanel, tool: SessionTool): void {
  const params = panelParams(panel);
  const session = paneSession(panel);
  const scope = paneScopeId(panel) ?? "";
  setScopedSession({
    scopeId: scope,
    sessionId: params.sessionId ?? session?.id ?? null,
    threadRef: params.threadRef ?? null,
    title: session?.title?.trim() || "New chat",
    crumb: paneCrumb(panel),
  });
  if (scope && (tool === "crons" || tool === "files" || tool === "apps")) contextsState.selected = scope;
  switchView(tool);
}

function paneSessionId(panel: IDockviewPanel): string | null {
  if (paneKindEntry(panelParams(panel))) return null;
  return panelParams(panel).sessionId ?? paneSession(panel)?.id ?? null;
}

function sessionParent(sessionId: string): CoreSession | undefined {
  const parentId = sessionsState.list.find((row) => row.id === sessionId)?.parentSessionId;
  return parentId ? sessionsState.list.find((row) => row.id === parentId) : undefined;
}

function paneTools(panel: IDockviewPanel, countsReady: (() => void) | null): PaneAction[] {
  const scope = paneScopeId(panel);
  return PANE_TOOLS.map((t) => ({
    label: t.label,
    glyph: t.glyph,
    count: scope && countsReady ? scopeToolCount(t.tool, scope, countsReady) : null,
    run: () => openPaneTool(panel, t.tool),
  }));
}

function sessionActions(panel: IDockviewPanel): PaneAction[] {
  const sessionId = paneSessionId(panel);
  if (!sessionId) return [];
  return [
    { label: "Share conversation", glyph: Link, run: () => void openSessionShare(sessionId) },
    { label: "Archive session", glyph: Archive, run: () => archiveSessionById(sessionId) },
  ];
}

function headerButton(label: string, glyph: unknown, run: (e: MouseEvent) => void, hint = label): TemplateResult {
  return html`<button class="icon-btn subtle" type="button" ${tip(hint)} aria-label=${label} @click=${run}>
    ${glyph}
  </button>`;
}

function placeMenu(e: Event): void {
  const button = e.currentTarget as HTMLElement;
  const menu = button.nextElementSibling as HTMLElement;
  const rect = button.getBoundingClientRect();
  menu.style.top = `${rect.bottom + 6}px`;
  menu.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`;
}

function runFromMenu(e: Event, action: PaneAction): void {
  (e.currentTarget as HTMLElement).closest<HTMLElement>("[popover]")?.hidePopover?.();
  action.run();
}

function toggleExpanded(panel: IDockviewPanel): void {
  if (panel.api.isMaximized()) panel.api.exitMaximized();
  else panel.api.maximize();
}

export function toggleExpandedAt(target: EventTarget | null): void {
  const api = canvas.api;
  if (!api || api.groups.length < 2 || !(target instanceof Element)) return;
  if (!target.closest(".dv-tabs-and-actions-container") || target.closest("button, a, [popover]")) return;
  const panel = api.groups.find((g) => g.element.contains(target))?.activePanel;
  if (panel) toggleExpanded(panel);
}

function closeButton(panel: IDockviewPanel): TemplateResult {
  return html`<button
    class="icon-btn subtle split-tab-close"
    type="button"
    ${tip("Close tab")}
    aria-label="Close tab"
    @click=${(e: Event) => {
      e.stopPropagation();
      closePanels([panel]);
    }}
  >
    ${icon(X, 13)}
  </button>`;
}

function parentCrumb(panel: IDockviewPanel, parent: CoreSession): TemplateResult {
  return html`<button
      type="button"
      class="split-pane-parent"
      aria-label=${`Back to parent: ${sessionTitle(parent)}`}
      ${tip(sessionTitle(parent))}
      @pointerdown=${(event: Event) => event.stopPropagation()}
      @click=${(event: Event) => {
        event.stopPropagation();
        focusPane(panel.id);
        void openSession(parent);
      }}
    >
      <span class="split-pane-parent-icon">${icon(ArrowUpLeft, 13)}</span
      ><span class="split-pane-parent-label">${sessionTitle(parent)}</span></button
    ><span class="split-pane-crumb-sep">/</span>`;
}

export class PaneTab implements ITabRenderer {
  readonly element: HTMLElement;
  private panelId = "";
  private panel: IDockviewPanel | null = null;
  private inStrip = false;

  constructor() {
    this.element = document.createElement("span");
    this.element.className = "split-pane-title";
  }

  init(p: TabPartInitParameters): void {
    this.panelId = p.api.id;
    this.inStrip = p.tabLocation === "header";
    if (this.inStrip) paneTabs.add(this);
    this.draw();
  }

  update(): void {
    this.draw();
  }

  draw(): void {
    this.panel ??= canvas.api?.getPanel(this.panelId) ?? null;
    const panel = this.panel;
    if (!panel) return;
    const close = this.inStrip ? closeButton(panel) : nothing;
    const entry = paneKindEntry(panelParams(panel));
    if (entry) {
      const count = entry.kind.badge(entry.id);
      render(
        html`<span class="pane-kind-glyph">${icon(entry.kind.glyph, 12)}</span>
          <span class="split-pane-title-text">${entry.kind.title(entry.id)}</span>
          ${count > 0 ? html`<span class="pane-kind-count" title=${`${count} waiting on you`}>${count}</span>` : nothing}
          ${close}`,
        this.element,
      );
      return;
    }
    const session = paneSession(panel);
    const crumb = paneCrumb(panel);
    const background = paneBackground(panel);
    const sessionId = paneSessionId(panel);
    const parent = sessionId ? sessionParent(sessionId) : undefined;
    render(
      html`${paneIsWorking(panel) ? workingMark() : nothing}
        ${paneAwaitsInput(panel) ? html`<span class="awaiting-dot" aria-label="Waiting for your reply"></span>` : nothing}
        ${
          crumb
            ? html`<span class="split-pane-crumb">${crumb}</span><span class="split-pane-crumb-sep">/</span>`
            : nothing
        }
        ${parent ? parentCrumb(panel, parent) : nothing}
        <span class="split-pane-title-text" dir="auto">${paneTitle(panel)}</span>
        ${paneHeaderExtra(session?.id) ?? sessionPersonaChip(session)}
        ${session?.fireAndForget ? fireAndForgetMark() : nothing}
        ${
          background
            ? html`<span class="bg-chip" aria-label=${background.label} ${tip(background.label)}
                >${backgroundIcons(background)}</span
              >`
            : nothing
        }
        ${close}`,
      this.element,
    );
  }

  dispose(): void {
    paneTabs.delete(this);
  }
}

export class PaneActions implements IHeaderActionsRenderer {
  readonly element: HTMLElement;
  private listeners: DockviewIDisposable[] = [];
  private props: IGroupHeaderProps | null = null;

  constructor() {
    this.element = document.createElement("span");
    this.element.className = "split-pane-actions";
    this.element.addEventListener("pointerdown", () => {
      const panel = this.props?.group.activePanel;
      if (panel) focusPane(panel.id);
    });
  }

  init(props: IGroupHeaderProps): void {
    this.props = props;
    paneActions.add(this);
    this.listeners = [
      props.group.api.onDidActivePanelChange(() => this.draw()),
      props.group.api.onDidDimensionsChange((size) =>
        this.element.classList.toggle("splits-down", besideEdge(size.width, size.height) === "bottom"),
      ),
    ];
    this.draw();
  }

  draw(): void {
    const api = canvas.api;
    const group = api?.groups.find((g) => g.id === this.props?.group.id);
    const panel = group?.activePanel ?? group?.panels[0];
    if (!api || !group || !panel) return;
    const single = api.panels.length === 1;
    const tools = paneTools(panel, single ? () => this.draw() : null);
    const session = sessionActions(panel);
    const count = (a: PaneAction) => (a.count ? html`<span class="session-tool-count">${a.count}</span>` : nothing);
    const menuItem = (a: PaneAction) =>
      html`<button class="session-menu-option" type="button" role="menuitem" @click=${(e: Event) => runFromMenu(e, a)}>
        ${icon(a.glyph, 15)}<span>${a.label}</span>${count(a)}
      </button>`;
    const expanded = group.api.isMaximized();
    render(
      html`<span class="pane-actions-inline"
          >${[...tools, ...session].map(
            (a) =>
              html`<button class="session-tool" type="button" aria-label=${a.label} ${tip(a.label)} @click=${a.run}>
                ${icon(a.glyph, 15)}${count(a)}
              </button>`,
          )}</span
        ><span class="pane-actions-folded"
          ><button
            class="icon-btn subtle"
            type="button"
            popovertarget=${`pane-menu-${group.id}`}
            aria-haspopup="menu"
            aria-label="More"
            ${tip("More")}
            @click=${placeMenu}
          >
            ${icon(Ellipsis, 16)}
          </button>
          <div id=${`pane-menu-${group.id}`} class="session-menu-popover pane-menu" role="menu" popover>
            ${session.map(menuItem)}
            ${session.length ? html`<div class="pane-menu-sep" role="separator"></div>` : nothing}
            ${tools.map(menuItem)}
          </div></span
        >${
          expanded
            ? html`<button
                class="icon-btn pane-restore"
                type="button"
                aria-label="Restore split view"
                ${tip("Restore split view (Esc)")}
                @click=${() => toggleExpanded(panel)}
              >
                ${icon(Minimize2, 14)}<span>Show all ${api.groups.length}</span>
              </button>`
            : headerButton(
                "Split pane",
                html`<span class="pane-split-right">${icon(Columns2, 15)}</span
                  ><span class="pane-split-down">${icon(Rows2, 15)}</span>`,
                (e) => splitPane(panel.id, besideOf(panel, e.altKey), {}),
                `Split pane. ${isMac ? "⌥" : "Alt"}-click splits the other way`,
              )
        }${single || expanded ? nothing : headerButton("Expand pane", icon(Maximize2, 14), () => toggleExpanded(panel))}${
          single
            ? nothing
            : html`<span class="split-group-close"
                >${headerButton("Close pane", icon(X, 15), () => closePanels([...group.panels]))}</span
              >`
        }`,
      this.element,
    );
  }

  dispose(): void {
    paneActions.delete(this);
    for (const listener of this.listeners) listener.dispose();
    this.props = null;
  }
}

function computeHeaderSignature(): string {
  return (canvas.api?.panels ?? [])
    .map((p) => {
      const session = paneSession(p);
      const parent = session?.parentSessionId
        ? sessionsState.list.find((row) => row.id === session.parentSessionId)
        : undefined;
      const kind = paneKindEntry(panelParams(p));
      return [
        p.id,
        session?.id,
        paneCrumb(p),
        paneTitle(p),
        paneIsWorking(p),
        paneAwaitsInput(p),
        paneBackground(p)?.label,
        kind?.kind.badge(kind.id),
        session?.parentSessionId,
        parent?.title,
        session?.personaId ? personaName(session.personaId) : "",
        session?.fireAndForget,
        paneHeaderExtraKey(session?.id),
      ].join("|");
    })
    .join("~");
}

export function drawHeaders(): void {
  for (const tab of paneTabs) tab.draw();
  for (const actions of paneActions) actions.draw();
}

export function refreshHeaders(): void {
  headerSignature = computeHeaderSignature();
  drawHeaders();
  syncDocumentTitle();
  if (appState.currentView === "chats") syncUrlFromState();
}

export function notifyPanesChanged(): void {
  if (!splitState.active || !canvas.api) return;
  if (computeHeaderSignature() !== headerSignature) refreshHeaders();
}

export function forgetHeaders(): void {
  paneTabs.clear();
  paneActions.clear();
  headerSignature = "";
}

onPaneHeaderExtrasChange(() => notifyPanesChanged());
