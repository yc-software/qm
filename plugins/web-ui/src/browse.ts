import { html, nothing, render, type TemplateResult } from "lit";
import {
  Bot,
  Box,
  Boxes,
  Brain,
  Clock,
  Files,
  KeyRound,
  Repeat,
  Rocket,
  ShieldUser,
  Webhook,
  type IconNode,
} from "lucide";
import { deepLinkPath, isPlainLeftClick, UI_BASE } from "./deep-link";
import { nextGridIndex } from "./grid-nav";
import { ADMIN_HOME_URL, appState, can, switchView } from "./shell";
import { icon } from "./icons";
import type { View } from "./shell-state";
import { brandName } from "./ui";

interface Destination {
  view: View | null;
  href: string;
  glyph: IconNode;
  label: string;
  blurb: string;
  about: string;
}

const BROWSE_COLUMNS = 2;

const browseState = { open: false, sel: 0 };

let host: HTMLDivElement | null = null;

export function destinations(): Destination[] {
  const qm = brandName();
  const to = (view: View, glyph: IconNode, label: string, blurb: string, about = ""): Destination => ({
    view,
    href: deepLinkPath(UI_BASE, view, null),
    glyph,
    label,
    blurb,
    about,
  });
  const list: Destination[] = [
    to("contexts", Boxes, "Contexts", "Channels, group chats, and workspace settings"),
    to(
      "files",
      Files,
      "Files",
      `Everything you and ${qm} have shared`,
      `Files you've given ${qm} and the ones it has made for you.`,
    ),
    to(
      "crons",
      Clock,
      "Crons",
      "Work that runs on a schedule",
      `Work ${qm} does on a schedule, whether or not you're around.`,
    ),
    to(
      "webhooks",
      Webhook,
      "Webhooks",
      `Inbound events that wake ${qm}`,
      `Work ${qm} starts the moment something happens in another tool.`,
    ),
    to(
      "keychain",
      KeyRound,
      "Keychain",
      "Connected accounts and credentials",
      `The accounts and keys ${qm} can use on your behalf, and who else may use them.`,
    ),
    to(
      "apps",
      Rocket,
      "Apps",
      `Web apps ${qm} builds and hosts for you`,
      `Real web apps ${qm} builds and hosts for you: dashboards, trackers, internal tools. Describe one and get a link your team can open.`,
    ),
    to(
      "memory",
      Brain,
      "Memory",
      `What ${qm} remembers about your work`,
      `What ${qm} has learned about you and your work, so you don't explain it twice. Edit or forget anything here.`,
    ),
    to(
      "skills",
      Box,
      "Skills",
      `Procedures you teach ${qm} once and call by name`,
      `Show ${qm} how you like something done once, then call it by name in any chat.`,
    ),
    to(
      "personas",
      Bot,
      "Bots",
      `${qm} given one job to own, like your inbox`,
      `A bot is ${qm} given one job to own, like your outreach or your inbox, with its own instructions, memory and logins.`,
    ),
  ];
  if (can("loops"))
    list.push(
      to(
        "loops",
        Repeat,
        "Loops",
        `Standing work ${qm} keeps pushing forward`,
        `Standing queues of work ${qm} clears on its own, starting with a shadow run you review.`,
      ),
    );
  if (can("admin") || can("owner")) {
    list.push({
      view: null,
      href: can("admin") ? ADMIN_HOME_URL : ADMIN_HOME_URL.replace(/\/history$/, "/governance"),
      glyph: ShieldUser,
      label: "Admin",
      blurb: "Org settings, people, and policy",
      about: "",
    });
  }
  return list;
}

export function aboutTab(view: View): string {
  return destinations().find((d) => d.view === view)?.about ?? "";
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
  if (!d.view) {
    location.href = d.href;
    return;
  }
  switchView(d.view);
}

function onGridKeydown(e: KeyboardEvent): void {
  const list = browseDestinations();
  if (e.key === "Escape") {
    e.preventDefault();
    closeBrowse();
    return;
  }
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
          <span class="chat-search-kbd">esc</span>
        </div>
        <div class="browse-grid" role="group" aria-label="Destinations">${browseDestinations().map(tile)}</div>
      </div>
    </div>
  `;
}
