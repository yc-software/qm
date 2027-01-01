import { html, nothing, render, type TemplateResult } from "lit";
import {
  Bot,
  Box,
  Boxes,
  Brain,
  Clock,
  Download,
  Files,
  KeyRound,
  Repeat,
  Rocket,
  ShieldUser,
  Webhook,
  type IconNode,
} from "lucide";
import { desktopDownloadUrl } from "./core-fetch";
import { deepLinkPath, isPlainLeftClick, UI_BASE } from "./deep-link";
import { inDesktopApp } from "./desktop-computer";
import { nextGridIndex } from "./grid-nav";
import { ADMIN_HOME_URL, appState, can, switchView } from "./shell";
import { icon } from "./icons";
import type { View } from "./shell-state";

interface Destination {
  view: View | null;
  href: string;
  glyph: IconNode;
  label: string;
  blurb: string;
  newTab?: boolean;
}

const BROWSE_COLUMNS = 2;

const browseState = { open: false, sel: 0 };

let host: HTMLDivElement | null = null;

export function destinations(): Destination[] {
  const to = (view: View, glyph: IconNode, label: string, blurb: string): Destination => ({
    view,
    href: deepLinkPath(UI_BASE, view, null),
    glyph,
    label,
    blurb,
  });
  const list: Destination[] = [
    to("contexts", Boxes, "Contexts", "Channels, group chats, and workspace settings"),
    to("files", Files, "Files", "Everything you and QM have shared"),
    to("crons", Clock, "Crons", "Work that runs on a schedule"),
    to("webhooks", Webhook, "Webhooks", "Inbound events that wake QM"),
    to("keychain", KeyRound, "Keychain", "Connected accounts and credentials"),
    to("apps", Rocket, "Apps", "What QM has shipped for you"),
    to("memory", Brain, "Memory", "What QM remembers about your work"),
    to("skills", Box, "Skills", "Reusable procedures QM can follow"),
    to("personas", Bot, "Bots", "Reusable roles you can chat with"),
  ];
  if (can("loops")) list.push(to("loops", Repeat, "Loops", "Standing work QM keeps pushing forward"));
  if (can("admin") || can("owner")) {
    list.push({
      view: null,
      href: can("admin") ? ADMIN_HOME_URL : ADMIN_HOME_URL.replace(/\/history$/, "/governance"),
      glyph: ShieldUser,
      label: "Admin",
      blurb: "Org settings, people, and policy",
    });
  }
  if (!inDesktopApp()) {
    list.push({
      view: null,
      href: desktopDownloadUrl(),
      glyph: Download,
      label: "Desktop app",
      blurb: "Download QM for Mac",
      newTab: true,
    });
  }
  return list;
}

const SIDEBAR_VIEWS: readonly View[] = ["personas", "apps"];

type SidebarDestination = Destination & { view: View };

const inSidebar = (d: Destination): d is SidebarDestination => d.view !== null && SIDEBAR_VIEWS.includes(d.view);

export function sidebarDestinations(): SidebarDestination[] {
  return destinations()
    .filter(inSidebar)
    .sort((a, b) => SIDEBAR_VIEWS.indexOf(a.view) - SIDEBAR_VIEWS.indexOf(b.view));
}

function browseDestinations(): Destination[] {
  return destinations().filter((d) => !inSidebar(d));
}

export function openBrowse(): void {
  if (browseState.open) return;
  browseState.open = true;
  const current = browseDestinations().findIndex((d) => d.view === appState.currentView);
  browseState.sel = current >= 0 ? current : 0;
  draw();
  requestAnimationFrame(() => host?.querySelector<HTMLElement>(".browse-tile.selected")?.focus());
}

export function closeBrowse(): void {
  if (!browseState.open) return;
  browseState.open = false;
  draw();
}

function ensureHost(): HTMLDivElement {
  if (!host) {
    host = document.createElement("div");
    host.className = "browse-host";
    document.body.appendChild(host);
  }
  return host;
}

function draw(): void {
  render(browseState.open ? paletteTpl() : nothing, ensureHost());
}

function go(d: Destination): void {
  closeBrowse();
  if (d.newTab) {
    window.open(d.href, "_blank", "noopener,noreferrer");
    return;
  }
  if (!d.view) {
    location.href = d.href;
    return;
  }
  switchView(d.view);
}

function onGridKeydown(e: KeyboardEvent): void {
  if (e.key === "Escape") {
    e.preventDefault();
    closeBrowse();
    return;
  }
  if (e.target instanceof HTMLButtonElement) return;
  const list = browseDestinations();
  const next = nextGridIndex(browseState.sel, e.key, list.length, BROWSE_COLUMNS);
  if (next !== null) {
    e.preventDefault();
    browseState.sel = next;
    draw();
    requestAnimationFrame(() => host?.querySelector<HTMLElement>(".browse-tile.selected")?.focus());
    return;
  }
  if (e.key === "Enter" || e.key === " ") {
    const d = list[browseState.sel];
    if (!d) return;
    e.preventDefault();
    go(d);
  }
}

function tile(d: Destination, i: number): TemplateResult {
  return html`<a
    class="browse-tile ${i === browseState.sel ? "selected" : ""} ${d.view === appState.currentView ? "current" : ""}"
    href=${d.href}
    target=${d.newTab ? "_blank" : nothing}
    rel=${d.newTab ? "noreferrer noopener" : nothing}
    tabindex=${i === browseState.sel ? "0" : "-1"}
    @focus=${() => {
      if (browseState.sel === i) return;
      browseState.sel = i;
      draw();
    }}
    @click=${(e: MouseEvent) => {
      if (!isPlainLeftClick(e)) return;
      e.preventDefault();
      go(d);
    }}
  >
    <span class="browse-tile-icon">${icon(d.glyph, 18)}</span>
    <span class="browse-tile-text">
      <span class="browse-tile-label">${d.label}</span>
      <span class="browse-tile-blurb">${d.blurb}</span>
    </span>
  </a>`;
}

export function paletteDismiss(close: () => void): TemplateResult {
  return html`<span class="chat-search-kbd">esc</span>
    <button class="chat-search-cancel" type="button" @click=${close}>Cancel</button>`;
}

function paletteTpl(): TemplateResult {
  return html`
    <div
      class="chat-search-overlay browse-overlay"
      @pointerdown=${(e: PointerEvent) => {
        if (e.target === e.currentTarget) closeBrowse();
      }}
    >
      <div class="chat-search-palette browse-palette" role="dialog" aria-label="Browse" @keydown=${onGridKeydown}>
        <div class="chat-search-inputrow browse-head">
          <span class="browse-title">Browse</span>
          ${paletteDismiss(closeBrowse)}
        </div>
        <div class="browse-grid" role="group" aria-label="Destinations">${browseDestinations().map(tile)}</div>
      </div>
    </div>
  `;
}
